import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { AppConfig } from "./config.js";
import { errorMessage } from "./errors.js";
import { Hub, OWNER_ID, connectorPrompt } from "./hosted.js";
import { readBody, requestToken, serveSdkFile } from "./passkey/bridge.js";
import { OAuthServer } from "./oauth.js";
import { log } from "./runtime.js";
import { createServer } from "./server.js";
import { pageHeaders, sendNotice, serveAsset } from "./web/static.js";

const LANDING_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "web", "landing.html");
const SIGNUPS_PER_IP_PER_HOUR = 10;
/** Whatever addresses claim, sign-ups overall stay bounded. */
const SIGNUPS_PER_HOUR = 300;
/** MCP sessions kept per user; opening another closes the oldest. */
const SESSIONS_PER_USER = 10;
/** Claude registers from shared servers, but identical registrations are deduplicated, so this only bites on junk. */
const REGISTRATIONS_PER_IP_PER_HOUR = 60;

/**
 * The caller's address, for rate limits. On Render the first X-Forwarded-For
 * entry is whatever the client sent (audit M3); Cloudflare, in front of
 * Render, sets CF-Connecting-IP and overwrites a client's own. The global
 * caps hold either way.
 */
export function clientAddress(req: http.IncomingMessage): string {
  const cf = req.headers["cf-connecting-ip"];
  if (typeof cf === "string" && net.isIP(cf.trim())) return cf.trim();
  const fwd = req.headers["x-forwarded-for"];
  const first = typeof fwd === "string" ? fwd.split(",")[0]!.trim() : "";
  return first || req.socket.remoteAddress || "?";
}

/** Allows `perAddress` requests per address an hour, and `total` from everyone. */
export function hourlyLimiter(perAddress: number, total = Infinity): (req: http.IncomingMessage) => boolean {
  const hits = new Map<string, number[]>();
  let all: number[] = [];
  return (req) => {
    const t = Date.now();
    const since = t - 3_600_000;
    if (hits.size > 5_000) for (const [k, v] of hits) if (v.at(-1)! <= since) hits.delete(k);
    all = all.filter((x) => x > since);
    const ip = clientAddress(req);
    const recent = (hits.get(ip) ?? []).filter((x) => x > since);
    if (recent.length >= perAddress || all.length >= total) return false;
    recent.push(t);
    all.push(t);
    hits.set(ip, recent);
    return true;
  };
}

export interface HttpOptions {
  port: number;
  origin: string;
  /** Interface to listen on. Default: all of them. */
  host?: string;
  /** Optional: connector secret for the single wallet that predates multi-user mode. */
  ownerSecret?: string;
  maxActive: number;
  idleMs: number;
  /**
   * Redirect requests for any other host (e.g. the *.onrender.com address)
   * to `origin`, so every passkey and link uses one domain.
   */
  canonicalRedirect?: boolean;
}

/**
 * Hosted mode: anyone can create a Bitdrum wallet from the landing page and
 * gets a personal MCP connector URL (/mcp/<token>) for claude.ai, which also
 * works in the Claude mobile apps. Each user's passkey page is served on the
 * same origin, so approvals happen with their Face ID.
 */
const escAttr = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** The landing page with the origin filled in, and the hashes its CSP allows for its inline scripts. */
function landingPage(origin: string): { html: string; hashes: string[] } {
  const html = fs.readFileSync(LANDING_FILE, "utf8").replaceAll("__ORIGIN__", escAttr(origin));
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => crypto.createHash("sha256").update(m[1]!).digest("base64"));
  return { html, hashes };
}

/** A request path fit for logs: personal connector tokens removed (audit L10). */
const logPath = (url: string | undefined) => (url ?? "").split("?")[0]!.replace(/^\/mcp\/[^/]+/, "/mcp/<token>");

export async function serveHttp(config: AppConfig, opts: HttpOptions): Promise<{ server: http.Server; hub: Hub }> {
  const hub = new Hub(config, { origin: opts.origin, maxActive: opts.maxActive, idleMs: opts.idleMs });
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; userId: string }>();
  const mcpUrl = (token: string) => `${opts.origin}/mcp/${token}`;
  const canonicalHost = new URL(opts.origin).host;

  const userFor = (token: string): string | undefined => {
    if (opts.ownerSecret && safeEqual(token, opts.ownerSecret)) return OWNER_ID;
    return hub.registry.findByToken(token)?.id;
  };

  const allow = hourlyLimiter(SIGNUPS_PER_IP_PER_HOUR, SIGNUPS_PER_HOUR);

  const oauth = new OAuthServer({ origin: opts.origin, dataDir: config.dataDir, hub, allow, allowRegister: hourlyLimiter(REGISTRATIONS_PER_IP_PER_HOUR) });

  const landing = landingPage(opts.origin);

  const handleMcp = async (userId: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const sessionId = req.headers["mcp-session-id"];
    let body: unknown;
    try {
      body = req.method === "POST" ? JSON.parse((await readBody(req)) || "null") : undefined;
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null }));
      return;
    }

    const existing = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
    if (existing && existing.userId === userId) {
      await hub.runtime(userId); // keeps the wallet from idling out mid-conversation
      return existing.transport.handleRequest(req, res, body);
    }

    if (req.method === "POST" && !sessionId && isInitializeRequest(body)) {
      // Each session holds a transport and a server: keep a bounded number per user (audit M7).
      const mine = [...sessions.values()].filter((x) => x.userId === userId);
      if (mine.length >= SESSIONS_PER_USER) await mine[0]!.transport.close();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, { transport, userId });
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) sessions.delete(transport.sessionId);
      };
      // If the wallet is closed for being idle, end the session; the client starts a new one.
      const rt = await hub.runtime(userId, () => void transport.close());
      if (userId !== OWNER_ID) hub.registry.touch(userId);
      await createServer(rt).connect(transport);
      return transport.handleRequest(req, res, body);
    }

    res
      .writeHead(sessionId ? 404 : 400, { "Content-Type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: sessionId ? "Session not found" : "No valid session" }, id: null }));
  };

  const route = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const p = url.pathname;

    if (p === "/healthz") {
      res.writeHead(200, { "Content-Type": "text/plain" }).end("ok");
      return;
    }
    if (opts.canonicalRedirect && req.headers.host && req.headers.host !== canonicalHost) {
      // 308 keeps the method and body, so MCP and OAuth POSTs follow it too.
      res.writeHead(308, { Location: `${opts.origin}${req.url ?? "/"}` }).end();
      return;
    }
    if (await oauth.handle(req, res)) return;
    // Global connector URL: one address for everyone, the OAuth token says who's calling.
    if (p === "/mcp") {
      const userId = oauth.userFor(req);
      if (!userId) return oauth.challenge(res, req.headers.authorization ? "invalid_token" : undefined);
      return handleMcp(userId, req, res);
    }
    // Personal connector URLs from before OAuth (and the owner wallet) keep working.
    if (p.startsWith("/mcp/")) {
      const userId = userFor(p.slice("/mcp/".length));
      if (!userId) {
        res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
        return;
      }
      return handleMcp(userId, req, res);
    }
    if (p.startsWith("/sdk/")) return serveSdkFile(p.slice("/sdk/".length), res);
    // Brand stylesheet, fonts and mark: no session token, since subresource requests carry none.
    if (p.startsWith("/assets/")) return serveAsset(p.slice("/assets/".length), res);

    if ((p === "/start" || p === "/signin") && req.method === "POST") {
      if (!allow(req)) {
        sendNotice(res, 429, "Too many attempts", "That is a lot of attempts from your network. Try again in an hour.");
        return;
      }
      const next =
        p === "/start"
          ? await hub.signup((_id, token) => ({ show: connectorPrompt("Your Bitdrum wallet is ready", mcpUrl(token)) }))
          : await hub.signin((id) => {
              // Recovering the link also signs every connected app out: the way to cut off a leaked token (audit M1).
              const apps = oauth.revokeUser(id);
              return { show: connectorPrompt("Welcome back", mcpUrl(hub.registry.rotateToken(id)), apps > 0) };
            });
      res.writeHead(303, { Location: next }).end();
      return;
    }

    const token = requestToken(req);
    if (p === "/" && !token && req.method === "GET") {
      res.writeHead(200, { ...pageHeaders(landing.hashes), "Cache-Control": "no-cache" }).end(landing.html);
      return;
    }
    if (p === "/" || p.startsWith("/api/")) {
      const bridge = token ? hub.bridgeFor(token) : undefined;
      if (bridge && (await bridge.handle(req, res))) return;
      sendNotice(res, 403, "This link has expired", "Ask Claude for a fresh link, or open the Bitdrum home page to sign in.");
      return;
    }
    sendNotice(res, 404, "Nothing here", "That address isn't part of Bitdrum.");
  };

  const server = http.createServer((req, res) => {
    route(req, res).catch((err) => {
      // Details stay in the log; the caller, maybe unauthenticated, gets a reference (audit M14).
      const ref = crypto.randomBytes(4).toString("hex");
      log(`http ${req.method} ${logPath(req.url)} failed [${ref}]: ${errorMessage(err)}`);
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain", "X-Content-Type-Options": "nosniff" }).end(`Something went wrong (ref ${ref}).`);
    });
  });

  await new Promise<void>((resolve) => server.listen(opts.port, opts.host ?? "0.0.0.0", resolve));
  log(`HTTP server on :${opts.port}, home page ${opts.origin}`);
  if (opts.ownerSecret) log(`owner connector URL: ${opts.origin}/mcp/<BITDRUM_SECRET>`);
  log(`global connector URL: ${opts.origin}/mcp (OAuth)`);
  return { server, hub };
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
