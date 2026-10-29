import crypto from "node:crypto";
import http from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { readBody } from "./passkey/bridge.js";
import { log, type Runtime } from "./runtime.js";
import { createServer } from "./server.js";

export interface HttpOptions {
  port: number;
  /** Path segment that guards the MCP endpoint: /mcp/<secret>. */
  secret: string;
  origin: string;
}

/**
 * Remote mode: MCP over Streamable HTTP for claude.ai custom connectors
 * (and so the Claude mobile apps), plus the passkey page on the same origin.
 */
export async function serveHttp(rt: Runtime, opts: HttpOptions): Promise<http.Server> {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const mcpPath = `/mcp/${opts.secret}`;

  const isMcpPath = (pathname: string): boolean => {
    const a = Buffer.from(pathname);
    const b = Buffer.from(mcpPath);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  const handleMcp = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const sessionId = req.headers["mcp-session-id"];
    const body = req.method === "POST" ? JSON.parse((await readBody(req)) || "null") : undefined;

    const existing = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
    if (existing) return existing.handleRequest(req, res, body);

    if (req.method === "POST" && !sessionId && isInitializeRequest(body)) {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, transport);
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) sessions.delete(transport.sessionId);
      };
      await createServer(rt).connect(transport);
      return transport.handleRequest(req, res, body);
    }

    res
      .writeHead(sessionId ? 404 : 400, { "Content-Type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: sessionId ? "Session not found" : "No valid session" }, id: null }));
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    (async () => {
      if (url.pathname === "/healthz") {
        res.writeHead(200, { "Content-Type": "text/plain" }).end("ok");
        return;
      }
      if (isMcpPath(url.pathname)) return handleMcp(req, res);
      if (rt.passkeys && (await rt.passkeys.bridge.handle(req, res))) return;
      res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
    })().catch((err) => {
      log(`http ${req.method} ${url.pathname} failed: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" }).end("Internal error");
    });
  });

  await new Promise<void>((resolve) => server.listen(opts.port, "0.0.0.0", resolve));
  log(`HTTP server on :${opts.port}`);
  log(`MCP connector URL: ${opts.origin}${mcpPath}`);
  return server;
}
