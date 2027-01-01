import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";

const executablePath =
  process.env.DIFFING_GH_PR_BROWSER_EXECUTABLE || undefined;

export default defineConfig({
  testDir: "./tests/gh-pr-browser",
  outputDir:
    process.env.DIFFING_E2E_OUTPUT_DIR ||
    join(tmpdir(), "diffing-gh-pr-browser-results"),
  workers: 1,
  retries: 0,
  timeout: 60_000,
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:4197",
    browserName: "chromium",
    serviceWorkers: "block",
    launchOptions: {
      executablePath,
    },
  },
  webServer: {
    command:
      "node node_modules/vite/bin/vite.js --config tests/gh-pr-browser/vite.config.ts",
    url: "http://127.0.0.1:4197/gh/pr",
    reuseExistingServer: !process.env.CI,
  },
});
