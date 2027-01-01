import { spawn } from "node:child_process";
import { join, resolve } from "node:path";

const pkgRoot = resolve(import.meta.dirname, "..");
const playwrightCli = join(
  pkgRoot,
  "node_modules",
  "@playwright",
  "test",
  "cli.js",
);

const child = spawn(
  process.execPath,
  [
    playwrightCli,
    "test",
    "--config",
    "playwright.local-diff.config.ts",
    ...process.argv.slice(2),
  ],
  {
    cwd: pkgRoot,
    stdio: "inherit",
    env: process.env,
  },
);

child.once("error", () => {
  process.exitCode = 1;
});
child.once("exit", (code) => {
  process.exitCode = code ?? 1;
});
