import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const CONTROL_PATH = "/__e2e/target";

function isAllowedLoopbackTarget(candidate: string): URL | null {
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:") return null;
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

// Serves the real src/ui app while dynamically proxying every /api/* request
// (including streaming SSE /api/live) to the active real diffing backend.
export default defineConfig({
  plugins: [
    react(),
    {
      name: "local-diff-dynamic-proxy",
      configureServer(server) {
        let targetUrl: URL | null = null;
        const activeSse = new Set<{
          req: http.ClientRequest;
          res: ServerResponse;
        }>();

        const destroySseStreams = () => {
          for (const entry of activeSse) {
            entry.req.destroy();
            if (!entry.res.writableEnded) entry.res.end();
          }
          activeSse.clear();
        };

        server.httpServer?.once("close", destroySseStreams);

        server.middlewares.use(async (req, res, next) => {
          const rawUrl = req.url ?? "/";
          const parsed = new URL(rawUrl, "http://127.0.0.1:4195");

          if (parsed.pathname === CONTROL_PATH) {
            if (req.method === "GET") {
              sendJson(res, 200, { url: targetUrl?.origin ?? null });
              return;
            }
            if (req.method === "POST") {
              try {
                const text = await readBody(req);
                const payload = text ? JSON.parse(text) : {};
                if (payload?.url === null) {
                  targetUrl = null;
                  destroySseStreams();
                  sendJson(res, 200, { url: null });
                  return;
                }
                const nextTarget =
                  typeof payload?.url === "string"
                    ? isAllowedLoopbackTarget(payload.url)
                    : null;
                if (!nextTarget) {
                  sendJson(res, 400, {
                    error: "Expected loopback http:// URL in { url }",
                  });
                  return;
                }
                const originChanged = targetUrl?.origin !== nextTarget.origin;
                targetUrl = nextTarget;
                if (originChanged) destroySseStreams();
                sendJson(res, 200, { url: targetUrl.origin });
              } catch {
                sendJson(res, 400, { error: "Invalid JSON body" });
              }
              return;
            }
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }

          if (!parsed.pathname.startsWith("/api/")) {
            next();
            return;
          }

          if (!targetUrl) {
            sendJson(res, 503, { error: "No E2E backend target activated" });
            return;
          }

          const isSse = parsed.pathname === "/api/live";
          const headers: http.OutgoingHttpHeaders = { ...req.headers };
          headers.host = targetUrl.host;

          req.socket?.setNoDelay?.(true);
          res.socket?.setNoDelay?.(true);

          const proxyReq = http.request(
            {
              protocol: targetUrl.protocol,
              hostname: targetUrl.hostname,
              port: targetUrl.port || 80,
              method: req.method,
              path: rawUrl,
              headers,
            },
            (proxyRes) => {
              const status = proxyRes.statusCode ?? 502;
              res.writeHead(status, proxyRes.headers);
              if (isSse) {
                res.flushHeaders();
              }
              proxyRes.pipe(res);
              proxyRes.on("end", () => {
                if (sseEntry) activeSse.delete(sseEntry);
              });
              proxyRes.on("error", () => {
                if (sseEntry) activeSse.delete(sseEntry);
                if (!res.writableEnded) res.end();
              });
            },
          );

          const sseEntry = isSse ? { req: proxyReq, res } : null;
          if (sseEntry) {
            activeSse.add(sseEntry);
            proxyReq.setTimeout(0);
            res.setTimeout?.(0);
          }

          proxyReq.on("error", (err) => {
            if (sseEntry) activeSse.delete(sseEntry);
            if (!res.headersSent) {
              sendJson(res, 502, {
                error: "Upstream backend unreachable",
                detail: err.message,
              });
            } else if (!res.writableEnded) {
              res.end();
            }
          });

          res.on("close", () => {
            if (sseEntry) activeSse.delete(sseEntry);
            if (!res.writableEnded) proxyReq.destroy();
          });

          req.pipe(proxyReq);
        });
      },
    },
  ],
  resolve: { dedupe: ["react", "react-dom"] },
  server: {
    host: "127.0.0.1",
    port: 4195,
    strictPort: true,
  },
});
