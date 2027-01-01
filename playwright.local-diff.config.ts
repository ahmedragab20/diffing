import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";

const executablePath =
  process.env.DIFFING_LOCAL_DIFF_BROWSER_EXECUTABLE || undefined;

const reporters: Array<["list"] | ["json", { outputFile: string }]> = [
  ["list"],
];
if (process.env.DIFFING_LOCAL_DIFF_REPORT) {
  reporters.push([
    "json",
    { outputFile: process.env.DIFFING_LOCAL_DIFF_REPORT },
  ]);
}

export default defineConfig({
  testDir: "./tests/local-diff-browser",
  outputDir:
    process.env.DIFFING_E2E_OUTPUT_DIR ||
    join(tmpdir(), "diffing-local-diff-browser-results"),
  workers: 1,
  retries: 0,
  timeout: 60_000,
  reporter: reporters,
  use: {
    baseURL: "http://127.0.0.1:4195",
    browserName: "chromium",
    serviceWorkers: "block",
    viewport: { width: 1440, height: 1000 },
    launchOptions: {
      executablePath,
    },
  },
  webServer: {
    command:
      "node node_modules/vite/bin/vite.js --config tests/local-diff-browser/vite.config.ts",
    url: "http://127.0.0.1:4195/__e2e/target",
    reuseExistingServer: !process.env.CI,
  },
});
