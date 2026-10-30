import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import Database from "better-sqlite3";
import { now } from "./db/index.js";
import type { Hub } from "./hosted.js";
import { readBody } from "./passkey/bridge.js";

/**
 * OAuth 2.1 authorization server for the MCP endpoint, per the MCP
 * authorization spec claude.ai implements: protected resource metadata
 * (RFC 9728), server metadata (RFC 8414), dynamic client registration
 * (RFC 7591) and PKCE (S256). The login screen is the user's passkey:
 * new users get a wallet, returning users are recognised by their passkey.
 */

const CODE_TTL = 10 * 60;
const ACCESS_TTL = 24 * 3600;
const REFRESH_TTL = 90 * 24 * 3600;

const hash = (v: string) => crypto.createHash("sha256").update(v).digest("hex");
const randomToken = () => crypto.randomBytes(32).toString("base64url");

interface ClientRow {
  client_id: string;
  client_name: string | null;
  redirect_uris: string;
}

interface CodeRow {
  client_id: string;
  user_id: string;
  redirect_uri: string;
  code_challenge: string;
  expires_at: number;
}

class OAuthStore {
  private readonly db: Database.Database;

  constructor(file: string) {
    this.db = new Database(file);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS clients (client_id TEXT PRIMARY KEY, client_name TEXT, redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS codes (code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tokens (token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, client_id TEXT NOT NULL, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
    `);
  }

  /** Registers a client. Identical metadata gets the same (public) client id back, so repeat registrations don't pile up. */
  addClient(name: string | null, redirectUris: string[]): { id: string; created: boolean } {
    const uris = JSON.stringify(redirectUris);
    const existing = this.db.prepare("SELECT client_id FROM clients WHERE client_name IS ? AND redirect_uris = ?").get(name, uris) as
      | { client_id: string }
      | undefined;
    if (existing) return { id: existing.client_id, created: false };
    const id = `bd_${crypto.randomBytes(12).toString("base64url")}`;
    this.db.prepare("INSERT INTO clients VALUES (?, ?, ?, ?)").run(id, name, uris, now());
    return { id, created: true };
  }

  clientCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM clients").get() as { n: number }).n;
  }

  client(id: string): (ClientRow & { uris: string[] }) | undefined {
    const row = this.db.prepare("SELECT * FROM clients WHERE client_id = ?").get(id) as ClientRow | undefined;
    return row && { ...row, uris: JSON.parse(row.redirect_uris) as string[] };
  }

  addCode(row: CodeRow): string {
    const code = randomToken();
    this.db
      .prepare("INSERT INTO codes VALUES (?, ?, ?, ?, ?, ?)")
      .run(hash(code), row.client_id, row.user_id, row.redirect_uri, row.code_challenge, row.expires_at);
    return code;
  }

  /** Single use: the code is deleted whether or not the exchange succeeds. */
  takeCode(code: string): CodeRow | undefined {
    const row = this.db.prepare("SELECT * FROM codes WHERE code_hash = ?").get(hash(code)) as CodeRow | undefined;
    this.db.prepare("DELETE FROM codes WHERE code_hash = ? OR expires_at < ?").run(hash(code), now());
    return row;
  }

  issue(clientId: string, userId: string) {
    const access = randomToken();
    const refresh = randomToken();
    const insert = this.db.prepare("INSERT INTO tokens VALUES (?, ?, ?, ?, ?)");
    insert.run(hash(access), "access", clientId, userId, now() + ACCESS_TTL);
    insert.run(hash(refresh), "refresh", clientId, userId, now() + REFRESH_TTL);
    this.db.prepare("DELETE FROM tokens WHERE expires_at < ?").run(now());
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refresh, scope: "bitdrum" };
  }

  userForAccess(token: string): string | undefined {
    const row = this.db
      .prepare("SELECT user_id FROM tokens WHERE token_hash = ? AND kind = 'access' AND expires_at > ?")
      .get(hash(token), now()) as { user_id: string } | undefined;
    return row?.user_id;
  }

  /** Refresh tokens rotate: the presented one is consumed. */
  takeRefresh(token: string, clientId: string): string | undefined {
    const row = this.db
      .prepare("SELECT user_id, client_id FROM tokens WHERE token_hash = ? AND kind = 'refresh' AND expires_at > ?")
      .get(hash(token), now()) as { user_id: string; client_id: string } | undefined;
    if (!row || row.client_id !== clientId) return undefined;
    this.db.prepare("DELETE FROM tokens WHERE token_hash = ?").run(hash(token));
    return row.user_id;
  }

  close(): void {
    this.db.close();
  }
}

export interface OAuthOptions {
  origin: string;
  dataDir: string;
  hub: Hub;
  /** Rate limit for starting sign-ups / sign-ins; false means refuse. */
  allow: (req: http.IncomingMessage) => boolean;
  /** Rate limit for registering new clients. */
  allowRegister: (req: http.IncomingMessage) => boolean;
}

/** Redirect hosts we know, and who they are. Anything else is shown by its host, as an unverified app. */
const KNOWN_APPS: Record<string, string> = { "claude.ai": "Claude", "claude.com": "Claude" };
const MAX_CLIENTS = 50_000;
const CSRF_COOKIE = "bd_csrf";

/**
 * Who a consent screen is really for. The client picks its own name, but the
 * code goes to the redirect URI's host, so that host is what the human is shown.
 */
function appFor(redirectUri: string): { name: string; host: string; known: boolean; local: boolean } {
  const u = new URL(redirectUri);
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  const known = KNOWN_APPS[u.hostname];
  return { name: known ?? (local ? "an app on this device" : u.hostname), host: u.host, known: known !== undefined, local };
}

export class OAuthServer {
  private readonly store: OAuthStore;
  readonly resource: string;
  readonly resourceMetadataUrl: string;

  constructor(private readonly opts: OAuthOptions) {
    this.store = new OAuthStore(path.join(opts.dataDir, "oauth.db"));
    this.resource = `${opts.origin}/mcp`;
    this.resourceMetadataUrl = `${opts.origin}/.well-known/oauth-protected-resource`;
  }

  /** The user a bearer token belongs to, if it's a valid access token. */
  userFor(req: http.IncomingMessage): string | undefined {
    const auth = req.headers.authorization;
    if (!auth?.startsWith("Bearer ")) return undefined;
    return this.store.userForAccess(auth.slice("Bearer ".length).trim());
  }

  /** 401 that points MCP clients at our OAuth metadata. */
  challenge(res: http.ServerResponse, error?: "invalid_token"): void {
    res
      .writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate": `Bearer resource_metadata="${this.resourceMetadataUrl}"${error ? `, error="${error}"` : ""}`,
        ...CORS,
      })
      .end(JSON.stringify({ error: error ?? "unauthorized", error_description: "Sign in to Bitdrum with your passkey." }));
  }

  /** Handles the OAuth endpoints; returns false for other paths. */
  async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const p = url.pathname;
    if (req.method === "OPTIONS" && (p.startsWith("/.well-known/") || p === "/register" || p === "/token")) {
      res.writeHead(204, CORS).end();
      return true;
    }
    if (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp") {
      json(res, 200, {
        resource: this.resource,
        authorization_servers: [this.opts.origin],
        bearer_methods_supported: ["header"],
        scopes_supported: ["bitdrum"],
        resource_name: "Bitdrum",
      });
      return true;
    }
    if (p === "/.well-known/oauth-authorization-server" || p === "/.well-known/openid-configuration") {
      const o = this.opts.origin;
      json(res, 200, {
        issuer: o,
        authorization_endpoint: `${o}/authorize`,
        token_endpoint: `${o}/token`,
        registration_endpoint: `${o}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["bitdrum"],
      });
      return true;
    }
    if (p === "/register" && req.method === "POST") {
      if (!this.opts.allowRegister(req)) {
        json(res, 429, { error: "slow_down", error_description: "Too many registrations from your network. Try again later." });
        return true;
      }
      return this.register(req, res);
    }
    if (p === "/authorize") return this.authorize(req, res, url);
    if (p === "/token" && req.method === "POST") return this.token(req, res);
    return false;
  }

  private async register(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    let body: { redirect_uris?: unknown; client_name?: unknown };
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      json(res, 400, { error: "invalid_client_metadata", error_description: "Body must be JSON." });
      return true;
    }
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((u): u is string => typeof u === "string") : [];
    if (uris.length === 0 || uris.length > 10 || !uris.every(validRedirect)) {
      json(res, 400, { error: "invalid_redirect_uri", error_description: "redirect_uris must be https URLs (or http://localhost)." });
      return true;
    }
    const name = typeof body.client_name === "string" ? body.client_name.slice(0, 100) : null;
    if (this.store.clientCount() >= MAX_CLIENTS) {
      json(res, 503, { error: "temporarily_unavailable", error_description: "Registration is closed right now." });
      return true;
    }
    const { id: clientId } = this.store.addClient(name, uris);
    json(res, 201, {
      client_id: clientId,
      client_id_issued_at: now(),
      client_name: name ?? undefined,
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
    return true;
  }

  private async authorize(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
    const params = req.method === "POST" ? new URLSearchParams(await readBody(req)) : url.searchParams;
    const clientId = params.get("client_id") ?? "";
    const redirectUri = params.get("redirect_uri") ?? "";
    const client = this.store.client(clientId);
    // Never redirect to an unverified URI: show the error instead.
    if (!client) return page(res, 400, errorPage("This app isn't registered with Bitdrum. Remove the connector and add it again."));
    if (!client.uris.includes(redirectUri)) return page(res, 400, errorPage("The return address doesn't match this app's registration."));

    const back = (query: Record<string, string>) => {
      const u = new URL(redirectUri);
      for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
      const state = params.get("state");
      if (state) u.searchParams.set("state", state);
      u.searchParams.set("iss", this.opts.origin);
      return u.toString();
    };
    const challenge = params.get("code_challenge") ?? "";
    if (params.get("response_type") !== "code" || params.get("code_challenge_method") !== "S256" || !/^[\w-]{43,128}$/.test(challenge)) {
      res.writeHead(303, { Location: back({ error: "invalid_request", error_description: "response_type=code with PKCE S256 is required" }) }).end();
      return true;
    }

    const resource = params.get("resource");
    if (resource !== null && resource.replace(/\/+$/, "") !== this.resource && resource.replace(/\/+$/, "") !== this.opts.origin) {
      res.writeHead(303, { Location: back({ error: "invalid_target", error_description: `This server only issues tokens for ${this.resource}` }) }).end();
      return true;
    }

    const app = appFor(redirectUri);
    if (req.method === "GET") {
      // Double-submit token: a form posted from another site can't carry our cookie (SameSite) or read the token.
      const csrf = randomToken();
      const secure = this.opts.origin.startsWith("https://") ? "; Secure" : "";
      res.setHeader("Set-Cookie", `${CSRF_COOKIE}=${csrf}; Path=/authorize; HttpOnly; SameSite=Lax; Max-Age=1800${secure}`);
      return page(res, 200, consentPage(app, client.client_name, params, csrf));
    }

    // Only the consent page itself may submit the choice (audit M13).
    const site = req.headers["sec-fetch-site"];
    const from = req.headers.origin;
    const cookie = /(?:^|;\s*)bd_csrf=([\w-]+)/.exec(req.headers.cookie ?? "")?.[1];
    const token = params.get("csrf") ?? "";
    if (
      (typeof site === "string" && site !== "same-origin") ||
      (typeof from === "string" && from !== this.opts.origin) ||
      !cookie ||
      !safeEqual(cookie, token)
    ) {
      return page(res, 403, errorPage("This sign-in didn't come from Bitdrum's own page. Go back to your app and connect again."));
    }

    const choice = params.get("choice");
    if (choice === "cancel") {
      res.writeHead(303, { Location: back({ error: "access_denied" }) }).end();
      return true;
    }
    if (!this.opts.allow(req)) return page(res, 429, errorPage("Too many attempts from your network. Try again in an hour."));

    const label = app.known ? `${app.name} (${app.host})` : app.host;
    const finish = (userId: string) => ({
      redirect: back({
        code: this.store.addCode({ client_id: clientId, user_id: userId, redirect_uri: redirectUri, code_challenge: challenge, expires_at: now() + CODE_TTL }),
      }),
      to: label,
    });
    const next = choice === "signin" ? await this.opts.hub.signin(finish, label) : await this.opts.hub.signup((id) => finish(id), label);
    res.writeHead(303, { Location: next }).end();
    return true;
  }

  private async token(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    const raw = await readBody(req);
    const params = (req.headers["content-type"] ?? "").includes("application/json")
      ? new URLSearchParams(Object.entries(JSON.parse(raw || "{}") as Record<string, string>))
      : new URLSearchParams(raw);
    const clientId = params.get("client_id") ?? "";
    if (!this.store.client(clientId)) {
      json(res, 401, { error: "invalid_client" });
      return true;
    }
    const grant = params.get("grant_type");
    if (grant === "authorization_code") {
      const code = this.store.takeCode(params.get("code") ?? "");
      const verifier = params.get("code_verifier") ?? "";
      const ok =
        code &&
        code.expires_at > now() &&
        code.client_id === clientId &&
        code.redirect_uri === params.get("redirect_uri") &&
        crypto.createHash("sha256").update(verifier).digest("base64url") === code.code_challenge;
      if (!ok) {
        json(res, 400, { error: "invalid_grant", error_description: "Code is invalid, expired, used, or the PKCE check failed." });
        return true;
      }
      json(res, 200, this.store.issue(clientId, code.user_id));
      return true;
    }
    if (grant === "refresh_token") {
      const userId = this.store.takeRefresh(params.get("refresh_token") ?? "", clientId);
      if (!userId) {
        json(res, 400, { error: "invalid_grant", error_description: "Refresh token is invalid or expired. Reconnect Bitdrum." });
        return true;
      }
      json(res, 200, this.store.issue(clientId, userId));
      return true;
    }
    json(res, 400, { error: "unsupported_grant_type" });
    return true;
  }

  close(): void {
    this.store.close();
  }
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, mcp-protocol-version",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS }).end(JSON.stringify(body));
}

function validRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    // OAuth 2.1: no fragments. No user info either: it only serves to disguise the host.
    if (u.hash || u.username || u.password) return false;
    return u.protocol === "https:" || (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1"));
  } catch {
    return false;
  }
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function page(res: http.ServerResponse, status: number, html: string): true {
  res
    .writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'",
    })
    .end(html);
  return true;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const STYLE = `
  body { min-height:100vh; display:grid; place-items:center; padding:20px; }
  main { width:100%; max-width:440px; padding:30px; border:1px solid var(--line); border-radius:var(--radius-lg); background:var(--surface); }
  .lockup { font-size:19px; margin-bottom:24px; }
  h1 { font-size:24px; line-height:1.2; margin:0 0 10px; }
  p { color:var(--body); margin:0 0 22px; }
  .btn { margin-top:10px; }
  .btn-quiet { color:var(--muted); font-weight:500; }
  .dest { margin:0 0 22px; padding:12px 14px; border:1px solid var(--line); border-radius:var(--radius); font-size:14px; }
  .dest b { font-family:var(--mono); font-weight:500; color:var(--ink); overflow-wrap:anywhere; }
  .warn { border-color:var(--danger); color:var(--ink); }
  small { display:block; margin-top:20px; padding-top:18px; border-top:1px solid var(--line); color:var(--muted); font-size:13px; }`;

/** Shared <head> for the consent pages: brand stylesheet plus the page's own rules. */
const HEAD = `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#17140f"><link rel="icon" href="/assets/favicon.png" type="image/png">
<link rel="stylesheet" href="/assets/brand.css"><style>${STYLE}</style>`;

const BRAND = `<div class="lockup"><img class="mark" src="/assets/favicon.png" alt="" width="24" height="24"><span class="wordmark">bitdrum</span></div>`;

/**
 * The consent screen names the app by where the code will be sent, never by
 * the name it registered with: any client can call itself "Claude" (audit H5).
 */
function consentPage(app: ReturnType<typeof appFor>, claimedName: string | null, params: URLSearchParams, csrf: string): string {
  const keep = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "scope", "resource"];
  const hidden =
    keep.map((k) => (params.get(k) !== null ? `<input type="hidden" name="${k}" value="${esc(params.get(k)!)}">` : "")).join("") +
    `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
  const where = app.known || app.local
    ? `<p class="dest">After you sign in, you go back to <b>${esc(app.host)}</b>.</p>`
    : `<p class="dest warn">Bitdrum doesn't know this app${claimedName ? `, which calls itself “${esc(claimedName)}”` : ""}. ` +
      `Signing in gives <b>${esc(app.host)}</b> access to your wallet. Only continue if you started this from ${esc(app.host)}.</p>`;
  return `<!doctype html><html lang="en"><head>${HEAD}
<title>Connect Bitdrum</title></head><body><main>${BRAND}
<h1>Connect Bitdrum to ${esc(app.name)}</h1>
<p>It will be able to check your balance and prepare payments. Every payment still needs your Face ID.</p>
${where}
<form method="post" action="/authorize">${hidden}
<button class="btn btn-block btn-primary" name="choice" value="signup">Create my wallet</button>
<button class="btn btn-block btn-secondary" name="choice" value="signin">I have a wallet: sign in</button>
<button class="btn btn-block btn-quiet" name="choice" value="cancel">Cancel</button>
</form>
<small>Experimental: use small amounts. Your keys come from your passkey; while your wallet is unlocked, Bitdrum's server holds them in memory to make payments.</small>
</main></body></html>`;
}

function errorPage(message: string): string {
  return `<!doctype html><html lang="en"><head>${HEAD}
<title>Bitdrum</title></head><body><main>${BRAND}<h1>Can't connect</h1><p>${esc(message)}</p></main></body></html>`;
}
