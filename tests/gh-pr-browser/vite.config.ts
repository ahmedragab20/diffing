import http from "node:http";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

function isAllowedLoopbackTarget(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
      parsed.port.length > 0
    );
  } catch {
    return false;
  }
}

async function readJsonBody(request: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf-8");
  return text ? JSON.parse(text) : {};
}

// Serves the real diffing UI and proxies /api/* dynamically to the active
// real backend URL registered per test via POST /__e2e/target. Zero /api mocks.
export default defineConfig({
  plugins: [
    react(),
    {
      name: "gh-pr-e2e-dynamic-proxy",
      configureServer(server) {
        let targetUrl: string | null = null;

        server.middlewares.use(async (request, response, next) => {
          const rawUrl = request.url ?? "/";
          const pathname = rawUrl.split("?")[0] ?? "/";

          if (pathname === "/__e2e/target") {
            response.setHeader("Content-Type", "application/json");
            if (request.method === "GET") {
              response.statusCode = 200;
              response.end(JSON.stringify({ target: targetUrl }));
              return;
            }
            if (request.method === "POST") {
              try {
                const body = (await readJsonBody(request)) as { url?: unknown };
                if (!isAllowedLoopbackTarget(body?.url)) {
                  response.statusCode = 400;
                  response.end(
                    JSON.stringify({
                      error: "url must be an http://127.0.0.1:<port> origin",
                    }),
                  );
                  return;
                }
                targetUrl = new URL(body.url).origin;
                response.statusCode = 200;
                response.end(JSON.stringify({ ok: true, target: targetUrl }));
              } catch (error) {
                response.statusCode = 400;
                response.end(
                  JSON.stringify({
                    error:
                      error instanceof Error ? error.message : "Invalid JSON",
                  }),
                );
              }
              return;
            }
            response.statusCode = 405;
            response.end(JSON.stringify({ error: "Method not allowed" }));
            return;
          }

          if (!pathname.startsWith("/api/")) return next();

          if (!targetUrl) {
            response.statusCode = 503;
            response.setHeader("Content-Type", "application/json");
            response.end(
              JSON.stringify({
                error:
                  "No active E2E backend registered. Call POST /__e2e/target first.",
              }),
            );
            return;
          }

          const upstreamUrl = new URL(rawUrl, targetUrl);
          const headers: http.OutgoingHttpHeaders = { ...request.headers };
          headers.host = upstreamUrl.host;

          const proxyReq = http.request(
            {
              protocol: upstreamUrl.protocol,
              hostname: upstreamUrl.hostname,
              port: upstreamUrl.port,
              method: request.method,
              path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
              headers,
            },
            (proxyRes) => {
              response.writeHead(
                proxyRes.statusCode ?? 502,
                proxyRes.statusMessage,
                proxyRes.headers,
              );
              if (
                String(proxyRes.headers["content-type"] ?? "").includes(
                  "text/event-stream",
                )
              ) {
                response.flushHeaders();
              }
              proxyRes.pipe(response);
              proxyRes.on("error", () => {
                if (!response.writableEnded) response.end();
              });
            },
          );

          proxyReq.on("error", (error) => {
            if (!response.headersSent) {
              response.writeHead(502, { "Content-Type": "application/json" });
              response.end(
                JSON.stringify({
                  error: `Proxy upstream error: ${error.message}`,
                }),
              );
            } else if (!response.writableEnded) {
              response.end();
            }
          });

          const abortUpstream = () => {
            if (!proxyReq.destroyed) proxyReq.destroy();
          };
          request.on("aborted", abortUpstream);
          response.on("close", () => {
            if (!response.writableEnded) abortUpstream();
          });

          request.pipe(proxyReq);
        });
      },
    },
  ],
  resolve: { dedupe: ["react", "react-dom"] },
  server: { host: "127.0.0.1", port: 4197, strictPort: true },
});
