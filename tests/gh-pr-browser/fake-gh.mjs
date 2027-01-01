#!/usr/bin/env node

const baseUrl = process.env.FAKE_GH_URL;
if (!baseUrl) {
  process.stderr.write("fake-gh: FAKE_GH_URL environment variable is not set\n");
  process.exit(1);
}

async function readStdin(argv) {
  const wantsStdin =
    argv.some((arg, i) => arg === "--input" && argv[i + 1] === "-") ||
    argv.includes("--input=-");
  if (!wantsStdin || process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf-8");
}

function writeAll(stream, content) {
  if (!content) return Promise.resolve();
  return new Promise((resolve) => {
    stream.write(content, () => resolve());
  });
}

try {
  const argv = process.argv.slice(2);
  const stdin = await readStdin(argv);
  const response = await fetch(`${baseUrl.replace(/\/$/, "")}/__gh`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ argv, stdin }),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    await writeAll(
      process.stderr,
      `fake-gh: control server returned HTTP ${response.status}: ${text}\n`,
    );
    process.exit(1);
  }
  const result = await response.json();
  if (typeof result.stdout === "string" && result.stdout.length > 0) {
    await writeAll(process.stdout, result.stdout);
  }
  if (typeof result.stderr === "string" && result.stderr.length > 0) {
    await writeAll(process.stderr, result.stderr);
  }
  process.exit(Number.isInteger(result.exitCode) ? result.exitCode : 1);
} catch (error) {
  await writeAll(
    process.stderr,
    `fake-gh: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
}
