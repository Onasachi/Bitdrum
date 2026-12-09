import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { adminPage } from "./admin.js";
import type { AppConfig } from "./config.js";
import { errorMessage } from "./errors.js";
import { Hub, OWNER_ID, connectorPrompt } from "./hosted.js";
import { markBrowser, readBody, requestToken, serveSdkFile } from "./passkey/bridge.js";
import { RecoveryPage } from "./passkey/recovery.js";
import { OAuthServer } from "./oauth.js";
import { log } from "./runtime.js";
import { createServer } from "./server.js";
import { pageHeaders, sendNotice, serveAsset } from "./web/static.js";
import { swapsPage } from "./web/swaps-page.js";
import { serveSignerBundle } from "./signer/serve.js";

const LANDING_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "web", "landing.html");
const PRIVACY_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "web", "privacy.html");
const SIGNUPS_PER_IP_PER_HOUR = 10;
/** Whatever addresses claim, sign-ups overall stay bounded. */
const SIGNUPS_PER_HOUR = 300;
/** MCP sessions kept per user; opening another closes the oldest. */
const SESSIONS_PER_USER = 10;
/** Claude registers from shared servers, but identical registrations are deduplicated, so this only bites on junk. */
const REGISTRATIONS_PER_IP_PER_HOUR = 60;
const REGISTRATIONS_PER_HOUR = 1_000;

const normalizedIp = (value: string) => value.startsWith("::ffff:") && net.isIP(value.slice(7)) === 4 ? value.slice(7) : value;

/** Exact socket-peer addresses only; forwarded headers are ignored unless explicitly enabled. */
export function trustedProxyIps(value = ""): string[] {
  const ips = value.split(",").map((ip) => ip.trim()).filter(Boolean);
  if (ips.some((ip) => net.isIP(ip) === 0)) throw new Error("BITDRUM_TRUSTED_PROXY_IPS must be a comma-separated list of IP addresses.");
  return [...new Set(ips.map(normalizedIp))];
}

/**
 * Only a configured proxy that overwrites CF-Connecting-IP may assert a
 * caller's address. Direct clients cannot rotate rate-limit buckets by
 * changing headers. X-Forwarded-For is never trusted.
 */
export function clientAddress(req: http.IncomingMessage, trustedPeers: readonly string[] = []): string {
  const peer = normalizedIp(req.socket.remoteAddress ?? "?");
  const cf = req.headers["cf-connecting-ip"];
  if (trustedPeers.some((ip) => normalizedIp(ip) === peer) && typeof cf === "string" && net.isIP(cf.trim())) return normalizedIp(cf.trim());
  return peer;
}

/** Allows `perAddress` requests per address an hour, and `total` from everyone. */
export function hourlyLimiter(perAddress: number, total = Infinity, trustedPeers: readonly string[] = []): (req: http.IncomingMessage) => boolean {
  const hits = new Map<string, number[]>();
  let all: number[] = [];
  return (req) => {
    const t = Date.now();
    const since = t - 3_600_000;
    if (hits.size > 5_000) for (const [k, v] of hits) if (v.at(-1)! <= since) hits.delete(k);
    all = all.filter((x) => x > since);
    const ip = clientAddress(req, trustedPeers);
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
  /** Exact peers allowed to set CF-Connecting-IP; those proxies must overwrite that header. */
  trustedProxyIps?: readonly string[];
  /** Opens the private totals page at /admin/. Without it that page doesn't exist. */
  adminKey?: string;
}

interface McpSession {
  transport: StreamableHTTPServerTransport;
  userId: string;
  initialized: boolean;
  onEvict?: () => void;
  closing?: Promise<void>;
}

/**
 * Hosted mode: anyone can create a Bitdrum wallet from the landing page and
 * gets a personal MCP connector URL (/mcp/<token>) for claude.ai, which also
 * works in the Claude mobile apps. Each user's passkey page is served on the
 * same origin, so approvals happen with their Face ID.
 */
const escAttr = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** The landing page with the origin filled in, and the hashes its CSP allows for its inline scripts. Only promises swaps, Solana and Naira payouts where they are on. */
function landingPage(origin: string, swaps: boolean, naira: boolean, solana = false): { html: string; hashes: string[] } {
  const html = fs
    .readFileSync(LANDING_FILE, "utf8")
    .replaceAll("__ORIGIN__", escAttr(origin))
    .replace(/<!--swaps-->([\s\S]*?)<!--\/swaps-->/g, swaps ? "$1" : "")
    .replace(/<!--naira-->([\s\S]*?)<!--\/naira-->/g, naira ? "$1" : "")
    .replace(/<!--solana-->([\s\S]*?)<!--\/solana-->/g, solana ? "$1" : "");
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => crypto.createHash("sha256").update(m[1]!).digest("base64"));
  return { html, hashes };
}

/** A request path fit for logs: personal connector tokens removed (audit L10). */
const logPath = (url: string | undefined) => (url ?? "").split("?")[0]!.replace(/^\/mcp\/[^/]+/, "/mcp/<token>");

export async function serveHttp(config: AppConfig, opts: HttpOptions): Promise<{ server: http.Server; hub: Hub }> {
  // Cashback that can't start stays off: it never pays from a wallet it can't check, and never takes the server down.
  const cashback = config.cashback
    ? await (await import("./cashback.js")).CashbackProgram.open(config, log).catch((err) => {
        log(`Cashback is off: ${errorMessage(err)}`);
        return undefined;
      })
    : undefined;
  // Bills that can't start stay off, like cashback. Their desk reads users' records through the hub, made just below.
  const bills = config.bills
    ? await (await import("./bills.js")).BillDesk.open(config, { files: () => hub.walletFiles(), withStore: (id, work) => hub.withStore(id, work) }, log).catch((err) => {
        log(`Bills are off: ${errorMessage(err)}`);
        return undefined;
      })
    : undefined;
  // Self's ID check for the Paycrest route. Its records sit outside every wallet's folder: they outlive account deletion.
  const selfChecks = config.paycrest?.self
    ? await (async () => {
        const { SelfChecks } = await import("./identity/checks.js");
        const { SelfClient } = await import("./identity/self.js");
        const self = config.paycrest!.self!;
        const checks = new SelfChecks({ client: new SelfClient({ apiKey: self.apiKey, flowId: self.flowId }), webhookSecret: self.webhookSecret, dataDir: config.dataDir, log });
        log(`Self ID check on for the Paycrest route (${checks.environment} key); webhook at ${opts.origin}/webhooks/self`);
        return checks;
      })()
    : undefined;
  // Runtimes only need the desk, not the bills wallet's key.
  const hub = new Hub({ ...config, bills: undefined }, { origin: opts.origin, maxActive: opts.maxActive, idleMs: opts.idleMs, ...(cashback ? { cashback } : {}), ...(bills ? { bills } : {}), ...(selfChecks ? { selfChecks } : {}) });
  const sessions = new Map<string, McpSession>();
  // Reserve before opening a runtime or connecting a transport. Opening and
  // closing transports both consume capacity until their cleanup completes.
  const slots = new Map<string, Set<McpSession>>();
  const userSlots = (userId: string) => {
    let mine = slots.get(userId);
    if (!mine) slots.set(userId, mine = new Set());
    return mine;
  };
  const forget = (entry: McpSession) => {
    if (entry.transport.sessionId) sessions.delete(entry.transport.sessionId);
    if (entry.onEvict) hub.removeEvictionListener(entry.userId, entry.onEvict);
    const mine = slots.get(entry.userId);
    mine?.delete(entry);
    if (!mine?.size) slots.delete(entry.userId);
  };
  const closeSession = (entry: McpSession): Promise<void> => {
    if (!entry.closing) {
      // Assign the promise before invoking close, whose onclose may run synchronously.
      entry.closing = Promise.resolve().then(() => entry.transport.close()).finally(() => forget(entry));
    }
    return entry.closing;
  };
  const mcpUrl = (token: string) => `${opts.origin}/mcp/${token}`;
  const canonicalHost = new URL(opts.origin).host;

  const userFor = (token: string): string | undefined => {
    if (opts.ownerSecret && safeEqual(token, opts.ownerSecret)) return OWNER_ID;
    return hub.registry.findByToken(token)?.id;
  };

  const allow = hourlyLimiter(SIGNUPS_PER_IP_PER_HOUR, SIGNUPS_PER_HOUR, opts.trustedProxyIps);

  const oauth = new OAuthServer({ origin: opts.origin, dataDir: config.dataDir, hub, allow,
    allowRegister: hourlyLimiter(REGISTRATIONS_PER_IP_PER_HOUR, REGISTRATIONS_PER_HOUR, opts.trustedProxyIps),
    allowToken: hourlyLimiter(1_200, 12_000, opts.trustedProxyIps) });

  // On only where every wallet gets it: a list of wallets is a trial, not something to promise.
  const landing = landingPage(opts.origin, Boolean(config.textile), Boolean(config.nairaPayouts), config.solana?.wallets === "all");
  const swaps = config.textile ? swapsPage() : undefined;
  const privacy = fs.readFileSync(PRIVACY_FILE, "utf8");
  const recovery = new RecoveryPage(hub.recoverySource());
  // Only with the API secret: without it no event could be told from a forgery.
  const paycrestEvents = config.paycrest?.apiSecret
    ? (await import("./paycrest-webhook.js")).paycrestWebhook({
        secret: config.paycrest.apiSecret,
        client: (await import("./wallet/paycrest.js")).sharedPaycrest(config.paycrest.apiKey),
        withStore: (id, work) => hub.withStore(id, work),
        log,
      })
    : undefined;

  const billEvents = bills?.webhook();
  const selfEvents = selfChecks?.webhook();

  // Paycrest's webhook needs its API secret. Open payouts are checked every minute either way.
  const paycrestWatch = config.paycrest
    ? (await import("./paycrest-watch.js")).watchPaycrestPayouts({
        client: (await import("./wallet/paycrest.js")).sharedPaycrest(config.paycrest.apiKey),
        wallets: () => hub.walletFiles(),
        withStore: (id, work) => hub.withStore(id, work),
        log,
      })
    : undefined;

  // Bitdrum's BNB account: checked once at start, so the log warns of a low balance before any move needs it.
  const bnbGas = config.bridge ? await (await import("./wallet/index.js")).bnbGasSponsor(config, log) : undefined;
  void bnbGas?.status().catch(() => {});

  const admin = opts.adminKey
    ? adminPage({ key: opts.adminKey, wallets: () => hub.walletRecords(), ...(cashback ? { cashback: () => cashback.totals() } : {}), ...(bnbGas ? { bnbGas: () => bnbGas.status() } : {}) })
    : undefined;

  const handleMcp = async (userId: string, req: http.IncomingMessage, res: http.ServerResponse, authorized: () => boolean, deny: () => void): Promise<void> => {
    // Reading a request body and opening a wallet can both wait on another
    // party. A credential accepted before either wait may have expired or
    // been revoked before this request starts any MCP work.
    const stillAuthorized = () => {
      if (authorized()) return true;
      deny();
      return false;
    };
    const sessionId = req.headers["mcp-session-id"];
    let body: unknown;
    try {
      body = req.method === "POST" ? JSON.parse((await readBody(req)) || "null") : undefined;
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null }));
      return;
    }
    if (!stillAuthorized()) return;

    const existing = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
    if (existing && existing.userId === userId) {
      await hub.runtime(userId); // keeps the wallet from idling out mid-conversation
      if (!stillAuthorized()) return;
      return existing.transport.handleRequest(req, res, body);
    }

    if (req.method === "POST" && !sessionId && isInitializeRequest(body)) {
      if (userSlots(userId).size >= SESSIONS_PER_USER) {
        const oldest = [...userSlots(userId)].find((entry) => entry.initialized && !entry.closing);
        if (oldest) await closeSession(oldest);
      }
      if (!stillAuthorized()) return;
      // Recheck after closing: other requests may have reserved the freed slot.
      const mine = userSlots(userId);
      if (mine.size >= SESSIONS_PER_USER) {
        res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "1" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Too many sessions are opening. Try again shortly." }, id: null }));
        return;
      }
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (id) => {
          entry.initialized = true;
          sessions.set(id, entry);
        },
      });
      const entry: McpSession = { transport, userId, initialized: false };
      entry.onEvict = () => { void closeSession(entry).catch((err) => log(`closing MCP session: ${errorMessage(err)}`)); };
      mine.add(entry);
      transport.onclose = () => { if (!entry.closing) forget(entry); };
      try {
        // If the wallet is closed for being idle, end the session; the client starts a new one.
        const rt = await hub.runtime(userId, entry.onEvict);
        if (!stillAuthorized()) return;
        if (entry.closing) {
          hub.removeEvictionListener(userId, entry.onEvict);
          res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "1" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "The wallet session closed while opening. Try again shortly." }, id: null }));
          return;
        }
        if (userId !== OWNER_ID) hub.registry.touch(userId);
        await rt.activity.run(async () => {
          await createServer(rt).connect(transport);
          if (!stillAuthorized()) return;
          await transport.handleRequest(req, res, body);
        });
      } catch (err) {
        await closeSession(entry);
        throw err;
      } finally {
        if (!entry.initialized) await closeSession(entry);
      }
      return;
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
    if (p === "/webhooks/paycrest" && paycrestEvents) return paycrestEvents(req, res);
    if (p === "/webhooks/falconpay" && billEvents) return billEvents(req, res);
    if (p === "/webhooks/self" && selfEvents) return selfEvents(req, res);
    if (admin && p === "/admin") {
      // A browser reuses a password for everything at or below the folder that asked for it.
      // Asking from /admin/ keeps the key off every other Bitdrum request.
      res.writeHead(308, { Location: "/admin/" }).end();
      return;
    }
    if (admin && p === "/admin/") return admin(req, res);
    if (await oauth.handle(req, res)) return;
    // Global connector URL: one address for everyone, the OAuth token says who's calling.
    if (p === "/mcp") {
      const userId = oauth.userFor(req);
      if (!userId) return oauth.challenge(res, req.headers.authorization ? "invalid_token" : undefined);
      return handleMcp(userId, req, res, () => oauth.userFor(req) === userId, () => oauth.challenge(res, "invalid_token"));
    }
    // Personal connector URLs from before OAuth (and the owner wallet) keep working.
    if (p.startsWith("/mcp/")) {
      const connectorToken = p.slice("/mcp/".length);
      const userId = userFor(connectorToken);
      if (!userId) {
        res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
        return;
      }
      return handleMcp(userId, req, res, () => userFor(connectorToken) === userId, () => { res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found"); });
    }
    if (p.startsWith("/sdk/")) return serveSdkFile(p.slice("/sdk/".length), res);
    if (p === "/signer.js") return serveSignerBundle(res);
    // Brand stylesheet, fonts and mark: no session token, since subresource requests carry none.
    if (p.startsWith("/assets/")) return serveAsset(p.slice("/assets/".length), res);
    if (await recovery.handle(req, res)) return;

    if ((p === "/start" || p === "/signin") && req.method === "POST") {
      if (!allow(req)) {
        sendNotice(res, 429, "Too many attempts", "That is a lot of attempts from your network. Try again in an hour.");
        return;
      }
      const browser = markBrowser(req, res, opts.origin);
      const next =
        p === "/start"
          ? await hub.signup((_id, token) => ({ show: connectorPrompt("Your Bitdrum wallet is ready", mcpUrl(token)) }), undefined, browser)
          : await hub.signin((id) => {
              // Recovering the link also signs every connected app out: the way to cut off a leaked token (audit M1).
              const apps = oauth.revokeUser(id);
              return { show: connectorPrompt("Welcome back", mcpUrl(hub.registry.rotateToken(id)), apps > 0) };
            }, undefined, browser);
      res.writeHead(303, { Location: next }).end();
      return;
    }

    if (p === "/swaps" && swaps && (req.method === "GET" || req.method === "HEAD")) {
      res.writeHead(200, { ...pageHeaders(), "Cache-Control": "public, max-age=300" }).end(swaps);
      return;
    }

    if (p === "/privacy" && (req.method === "GET" || req.method === "HEAD")) {
      res.writeHead(200, { ...pageHeaders(), "Cache-Control": "no-cache" }).end(privacy);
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

  server.on("close", () => {
    paycrestWatch?.stop();
    cashback?.stop();
    bills?.stop();
    selfChecks?.close();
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
