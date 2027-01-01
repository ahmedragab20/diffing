import { test, expect } from "@playwright/test";
import {
  attachPageErrors,
  createLocalDiffFixture,
  lookupFileAnchor,
  type LocalDiffFixture,
} from "./harness";

let fixture: LocalDiffFixture | null = null;

test.afterEach(async () => {
  if (fixture) {
    await fixture.cleanup();
    fixture = null;
  }
});

test("viewed files persist across real backend restart", async ({ page }) => {
  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      writeFile("a.ts", "export const a = 1;\n");
      writeFile("b.ts", "export const b = 1;\n");
      git("add", ".");
      git("commit", "-qm", "seed viewed");
      writeFile("a.ts", "export const a = 2;\n");
      writeFile("b.ts", "export const b = 2;\n");
    },
  });
  await fixture.activate();

  const errors = attachPageErrors(page);
  await page.goto("/");

  const cardA = page.locator('.file-diff-card[data-file-path="a.ts"]');
  await expect(cardA).toBeVisible();
  const putViewed = page.waitForResponse(
    (res) =>
      res.url().includes("/api/viewed") &&
      res.request().method() === "PUT" &&
      res.status() === 200,
  );
  await cardA.getByLabel("Mark as viewed").check();
  await putViewed;

  // Detach before intentionally stopping/restarting the backend (proxy emits transient 502).
  errors.assertNone();
  errors.detach();

  // Restart backend against same isolated storageDir (Backend #9).
  await fixture.restart();
  const viewedRes = await fixture.api("/api/viewed");
  expect(viewedRes.status).toBe(200);
  const viewed = (await viewedRes.json()) as string[];
  expect(viewed).toContain("a.ts");
});

test("stale viewed entries do not suppress unviewed warning when requireViewAllBeforeSend is true", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      writeFile("keep.ts", "export const k = 1;\n");
      writeFile("other.ts", "export const o = 1;\n");
      git("add", ".");
      git("commit", "-qm", "seed stale viewed");
      writeFile("keep.ts", "export const k = 2;\n");
      writeFile("other.ts", "export const o = 2;\n");
    },
  });
  await fixture.activate();

  await fixture.api("/api/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requireViewAllBeforeSend: true }),
  });
  // Mark one real file and one stale/absent file viewed so viewedFiles.size === totalFileCount (2).
  await fixture.api("/api/viewed", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filePath: "keep.ts", viewed: true }),
  });
  await fixture.api("/api/viewed", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filePath: "stale-deleted.ts", viewed: true }),
  });

  const errors = attachPageErrors(page);
  await page.goto("/");
  await page.locator("button.send-review-btn").click();

  // UI #9: other.ts is still unviewed; stale-deleted.ts must not make unviewedCount === 0.
  await expect(
    page.getByRole("note").filter({ hasText: "still unviewed" }),
  ).toBeVisible();

  errors.assertNone();
  errors.detach();
});

test("confirming Send with unviewed files still triggers secret scanner and blocks send", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      writeFile("secret.ts", "export const s = 1;\n");
      git("add", ".");
      git("commit", "-qm", "seed secret");
      writeFile("secret.ts", "export const s = 2;\n");
    },
  });
  await fixture.activate();

  await fixture.api("/api/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requireViewAllBeforeSend: true }),
  });

  let sendSucceeded = false;
  page.on("response", (res) => {
    if (
      res.url().includes("/api/review/send") &&
      res.request().method() === "POST" &&
      res.ok()
    ) {
      sendSucceeded = true;
    }
  });

  const errors = attachPageErrors(page);
  await page.goto("/");
  await page.locator("button.send-review-btn").click();
  await page.getByRole("radio", { name: /^Approve/ }).click();
  await page
    .locator("#srp-general-input")
    .fill("token ghp_123456789012345678901234567890123456");
  await page
    .locator('.send-review-popover[aria-label="Submit your review to the agent"]')
    .getByRole("button", { name: "Send review" })
    .click();

  const confirm = page.getByRole("alertdialog", {
    name: /Send with 1 unviewed file\?/,
  });
  await expect(confirm).toBeVisible();
  // Detach right before expected HTTP 400 from the server's secret scanner block.
  errors.assertNone();
  errors.detach();
  await confirm.getByRole("button", { name: "Send anyway" }).click();

  // UI #1: unviewed confirmation must NOT pass force: true and bypass secret detection.
  await expect(
    page.getByRole("alert").filter({ hasText: "possible secret" }),
  ).toBeVisible();
  expect(sendSucceeded).toBe(false);
});

test("SSE reconnects automatically after backend restart without reload and receives new comments", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      writeFile("live.ts", "export const live = 1;\n");
      git("add", ".");
      git("commit", "-qm", "seed live");
      writeFile("live.ts", "export const live = 2;\n");
    },
  });
  await fixture.activate();

  const errors = attachPageErrors(page);
  await page.goto("/");
  await expect(
    page.locator('.file-diff-card[data-file-path="live.ts"]'),
  ).toBeVisible();

  // Track navigation so we prove recovery happens without a page reload.
  let navigations = 0;
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigations++;
  });

  // Restart backend on the same port to drop the active SSE stream cleanly (UI #11 / Backend #1, #20).
  await fixture.restart();
  await page.waitForTimeout(400);

  const createRes = await fixture.api("/api/comments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filePath: "live.ts",
      side: "additions",
      lineNumber: 1,
      lineContent: "+export const live = 2;",
      body: "post-restart-sse-comment",
    }),
  });
  expect(createRes.status).toBe(201);
  const created = (await createRes.json()) as { id: string };

  await expect(page.locator(`#comment-${created.id}`)).toContainText(
    "post-restart-sse-comment",
    { timeout: 15_000 },
  );
  expect(navigations).toBe(0);

  errors.detach();
});

test("multi-round handoff waits for Round 2 instead of replaying Round 1", async () => {
  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      writeFile("handoff.ts", "export const h = 1;\n");
      git("add", ".");
      git("commit", "-qm", "seed handoff");
      writeFile("handoff.ts", "export const h = 2;\n");
    },
  });
  await fixture.activate();

  await fixture.api("/api/comments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filePath: "handoff.ts",
      side: "additions",
      lineNumber: 1,
      lineContent: "+export const h = 2;",
      body: "Round 1 feedback",
    }),
  });

  const round1Res = await fixture.api("/api/review/send", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      decision: "changes-requested",
      generalComment: "Round 1",
    }),
  });
  expect(round1Res.status).toBe(200);
  const round1 = (await round1Res.json()) as { round: number };
  expect(round1.round).toBe(1);

  // Explicit sinceRound=1 waits for Round 2 and returns keep-waiting on timeout.
  const awaitRes = await fixture.api(
    "/api/review/await?sinceRound=1&timeoutMs=1000",
  );
  expect(awaitRes.status).toBe(200);
  const awaitJson = (await awaitRes.json()) as { status: string };
  expect(awaitJson.status).toBe("keep-waiting");

  // CLI await-review without --since currently subtracts 1 from round and replays Round 1 (Backend #13).
  const cliResult = await fixture.runCli(["await-review", "--timeout", "2"]);
  expect(cliResult.stderr).not.toContain("DIFFING_REVIEW_ROUND=1");
  expect(cliResult.stderr).toContain("DIFFING_AWAIT_TIMEOUT");
  expect(cliResult.code).not.toBe(0);
});

test("dragging SendReviewPopover resize handle keeps popover open with typed note preserved", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      writeFile("resize.ts", "export const r = 1;\n");
      git("add", ".");
      git("commit", "-qm", "seed resize");
      writeFile("resize.ts", "export const r = 2;\n");
    },
  });
  await fixture.activate();

  const errors = attachPageErrors(page);
  await page.goto("/");

  await page.locator("button.send-review-btn").click();
  const popover = page.locator(
    '.send-review-popover[aria-label="Submit your review to the agent"]',
  );
  await expect(popover).toBeVisible();

  const noteInput = popover.locator("#srp-general-input");
  await noteInput.fill("Preserved draft note");

  const handle = popover.getByRole("separator", {
    name: "Resize submit panel",
    exact: true,
  });
  const box = await handle.boundingBox();
  expect(box).not.toBeNull();
  const startX = box!.x + box!.width / 2;
  const startY = box!.y + box!.height / 2;

  // Drag past max panel height so pointerup lands outside popover bounds (UI #16).
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX, startY + 320, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(150);

  await expect(popover).toBeVisible();
  await expect(noteInput).toHaveValue("Preserved draft note");

  errors.assertNone();
  errors.detach();
});

test("large diff benchmark (120 files, ~12k lines, 10 anchored comments)", async ({
  page,
}) => {
  test.setTimeout(120_000);

  const FILE_COUNT = 120;
  const ADDED_LINES_PER_FILE = 100;

  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      for (let i = 0; i < FILE_COUNT; i++) {
        const name = `files/file-${String(i).padStart(3, "0")}.ts`;
        writeFile(
          name,
          `export const header${i} = "base";\nexport const footer${i} = "end";\n`,
        );
      }
      git("add", ".");
      git("commit", "-qm", "seed 120 files");

      for (let i = 0; i < FILE_COUNT; i++) {
        const name = `files/file-${String(i).padStart(3, "0")}.ts`;
        const added = Array.from(
          { length: ADDED_LINES_PER_FILE },
          (_, j) => `export const v_${i}_${j} = ${j};`,
        );
        writeFile(
          name,
          `export const header${i} = "base";\n${added.join("\n")}\nexport const footer${i} = "end";\n`,
        );
      }
    },
  });
  await fixture.activate();

  // Confirm full patch is returned and not dropped.
  const diffRes = await fixture.api("/api/diff");
  expect(diffRes.status).toBe(200);
  const diffJson = (await diffRes.json()) as {
    patch: string;
    complete?: boolean;
  };
  expect(diffJson.complete).not.toBe(false);
  expect(diffJson.patch).toContain("diff --git a/files/file-000.ts");
  expect(diffJson.patch).toContain("diff --git a/files/file-119.ts");

  // Seed 10 comments with sourceAnchor across distinct files.
  for (let i = 0; i < 10; i++) {
    const filePath = `files/file-${String(i * 10).padStart(3, "0")}.ts`;
    const { snapshotId, fileIndex } = await lookupFileAnchor(fixture, filePath);
    const res = await fixture.api("/api/comments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filePath,
        side: "additions",
        lineNumber: 2,
        lineContent: `+export const v_${i * 10}_0 = 0;`,
        body: `Perf anchor comment ${i}`,
        snapshotId,
        fileIndex,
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

  const renderStart = Date.now();
  await page.goto("/");
  await expect(page.locator(".toolbar-meta")).toContainText("120 files", {
    timeout: 60_000,
  });
  await expect(page.locator(".file-diff-card").first()).toBeVisible();
  const initialRenderMs = Date.now() - renderStart;
  await page.waitForTimeout(400);

  const commentsStart = Date.now();
  const commentsRes = await fixture.api("/api/comments");
  expect(commentsRes.status).toBe(200);
  const commentsBody = (await commentsRes.json()) as unknown[];
  const getCommentsMs = Date.now() - commentsStart;
  expect(commentsBody.length).toBe(10);

  // Measure SSE refresh latency after touching 1 file.
  const refreshPromise = page.waitForResponse(
    (res) =>
      res.url().includes("/api/diff") &&
      res.request().method() === "GET" &&
      res.status() === 200,
    { timeout: 30_000 },
  );
  const sseStart = Date.now();
  const touched = fixture.readFile("files/file-000.ts");
  fixture.writeFile("files/file-000.ts", `${touched}// touched\n`);
  await refreshPromise;
  const sseRefreshMs = Date.now() - sseStart;

  console.log(
    `PERF_METRICS_LOCAL_DIFF=${JSON.stringify({
      initialRenderMs,
      sseRefreshMs,
      getCommentsMs,
      reviewStatusRequests,
    })}`,
  );
});
