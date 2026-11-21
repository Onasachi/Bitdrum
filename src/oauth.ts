import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import Database from "better-sqlite3";
import { now } from "./db/index.js";
import type { Hub } from "./hosted.js";
import { markBrowser, readBody } from "./passkey/bridge.js";
import { UserError } from "./errors.js";

/**
 * OAuth 2.1 authorization server for the MCP endpoint, per the MCP
 * authorization spec claude.ai implements: protected resource metadata
 * (RFC 9728), server metadata (RFC 8414), dynamic client registration
 * (RFC 7591) and PKCE (S256). The login screen is the user's passkey:
 * new users get a wallet, returning users are recognised by their passkey.
 */

const CODE_TTL = 10 * 60;
const ACCESS_TTL = 24 * 3600;
const REFRESH_TTL = 30 * 24 * 3600;
/** A rotated refresh token presented again within this window is a client retry, not theft. */
const REUSE_GRACE = 60;
const MAX_FAMILIES_PER_USER = 10;
const MAX_ROTATIONS_PER_FAMILY = 256;
const MAX_ACCESS_PER_FAMILY = 2;
const FAMILY_REFRESHES_PER_HOUR = 30;
const USER_ISSUES_PER_HOUR = 120;
const TOKEN_REQUESTS_PER_HOUR = 5_000;
const CLIENT_RETENTION = 30 * 24 * 3600;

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

type TokenPair = { access_token: string; token_type: string; expires_in: number; refresh_token: string; scope: string };
type TokenResult = { kind: "ok"; tokens: TokenPair } | { kind: "invalid" | "limited" };

interface FamilyRow {
  family: string;
  client_id: string;
  user_id: string;
  rotations: number;
  window_start: number;
  window_hits: number;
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
      CREATE TABLE IF NOT EXISTS revocations (user_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS auth_epoch (id INTEGER PRIMARY KEY CHECK (id = 1), epoch INTEGER NOT NULL);
      INSERT OR IGNORE INTO auth_epoch VALUES (1, 0);
    `);
    // Token families (one per sign-in) and rotation marks, for revocation and reuse detection.
    const columns = (this.db.prepare("PRAGMA table_info(tokens)").all() as Array<{ name: string }>).map((c) => c.name);
    if (!columns.includes("family")) this.db.exec("ALTER TABLE tokens ADD COLUMN family TEXT");
    if (!columns.includes("used_at")) this.db.exec("ALTER TABLE tokens ADD COLUMN used_at INTEGER");
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS tokens_family ON tokens(family);
      CREATE INDEX IF NOT EXISTS tokens_expiry ON tokens(expires_at);
      CREATE INDEX IF NOT EXISTS tokens_client_expiry ON tokens(client_id, expires_at);
      CREATE INDEX IF NOT EXISTS codes_client_expiry ON codes(client_id, expires_at);
      CREATE TABLE IF NOT EXISTS token_families (family TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_id TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, rotations INTEGER NOT NULL DEFAULT 0,
        window_start INTEGER NOT NULL DEFAULT 0, window_hits INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS token_families_user ON token_families(user_id, created_at);
      CREATE TABLE IF NOT EXISTS token_issuance (user_id TEXT PRIMARY KEY, window_start INTEGER NOT NULL, hits INTEGER NOT NULL);
    `);
    this.db.transaction(() => {
      this.cleanup();
      // Preserve ordinary pre-migration sessions. Oversized or ambiguous legacy
      // families must reconnect: deleting reuse markers alone would hide theft.
      this.db.prepare("UPDATE tokens SET family = token_hash WHERE family IS NULL").run();
      this.db.exec(`INSERT OR IGNORE INTO token_families (family, client_id, user_id, created_at, expires_at, rotations)
        SELECT family, MIN(client_id), MIN(user_id), MIN(expires_at - CASE WHEN kind = 'refresh' THEN ${REFRESH_TTL} ELSE ${ACCESS_TTL} END),
          MAX(expires_at), SUM(CASE WHEN kind = 'refresh' AND used_at IS NOT NULL THEN 1 ELSE 0 END)
        FROM tokens GROUP BY family`);
      const invalid = this.db.prepare(`SELECT family FROM tokens GROUP BY family
        HAVING COUNT(DISTINCT client_id) > 1 OR COUNT(DISTINCT user_id) > 1
          OR SUM(CASE WHEN kind = 'refresh' AND used_at IS NOT NULL THEN 1 ELSE 0 END) > ?
          OR SUM(CASE WHEN kind = 'refresh' AND used_at IS NULL THEN 1 ELSE 0 END) > 1`).all(MAX_ROTATIONS_PER_FAMILY) as Array<{ family: string }>;
      for (const row of invalid) this.revokeFamily(row.family);
      this.db.exec(`DELETE FROM tokens WHERE rowid IN (SELECT rid FROM (
        SELECT rowid AS rid, ROW_NUMBER() OVER (PARTITION BY family ORDER BY expires_at DESC, rowid DESC) AS n
        FROM tokens WHERE kind = 'access') WHERE n > ${MAX_ACCESS_PER_FAMILY})`);
      const users = this.db.prepare("SELECT DISTINCT user_id FROM token_families").all() as Array<{ user_id: string }>;
      for (const row of users) this.trimFamilies(row.user_id);
    }).immediate();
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
    this.cleanup();
    // Registrations without any live grant are reclaimable after a month.
    this.db.prepare(`DELETE FROM clients WHERE created_at <= ?
      AND NOT EXISTS (SELECT 1 FROM tokens WHERE tokens.client_id = clients.client_id AND expires_at > ?)
      AND NOT EXISTS (SELECT 1 FROM codes WHERE codes.client_id = clients.client_id AND expires_at > ?)`)
      .run(now() - CLIENT_RETENTION, now(), now());
    return (this.db.prepare("SELECT COUNT(*) AS n FROM clients").get() as { n: number }).n;
  }

  client(id: string): (ClientRow & { uris: string[] }) | undefined {
    const row = this.db.prepare("SELECT * FROM clients WHERE client_id = ?").get(id) as ClientRow | undefined;
    return row && { ...row, uris: JSON.parse(row.redirect_uris) as string[] };
  }

  authorizationEpoch(): number {
    return (this.db.prepare("SELECT epoch FROM auth_epoch WHERE id = 1").get() as { epoch: number }).epoch;
  }

  addCode(row: CodeRow, startedAtEpoch: number): string {
    this.cleanup();
    const revoked = this.db.prepare("SELECT epoch FROM revocations WHERE user_id = ?").get(row.user_id) as { epoch: number } | undefined;
    if (revoked && revoked.epoch > startedAtEpoch) throw new UserError("This sign-in was cancelled when you signed out. Start a new sign-in.");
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

  /** A sign-in starts one bounded family. The oldest sign-in is replaced at the user's cap. */
  issue(clientId: string, userId: string): TokenResult {
    return this.db.transaction((): TokenResult => {
      this.cleanup();
      if (!this.allowIssue(userId)) return { kind: "limited" };
      const family = randomToken();
      this.db.prepare("INSERT INTO token_families (family, client_id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
        .run(family, clientId, userId, now(), now() + REFRESH_TTL);
      const tokens = this.insertPair(clientId, userId, family);
      this.trimFamilies(userId);
      return { kind: "ok", tokens };
    }).immediate();
  }

  private insertPair(clientId: string, userId: string, family: string): TokenPair {
    const access = randomToken();
    const refresh = randomToken();
    const insert = this.db.prepare(
      "INSERT INTO tokens (token_hash, kind, client_id, user_id, expires_at, family, used_at) VALUES (?, ?, ?, ?, ?, ?, NULL)",
    );
    insert.run(hash(access), "access", clientId, userId, now() + ACCESS_TTL, family);
    insert.run(hash(refresh), "refresh", clientId, userId, now() + REFRESH_TTL, family);
    this.db.prepare("UPDATE token_families SET expires_at = ? WHERE family = ?").run(now() + REFRESH_TTL, family);
    // A short overlap permits requests using the preceding access token to finish.
    this.db.prepare(`DELETE FROM tokens WHERE token_hash IN (SELECT token_hash FROM tokens
      WHERE family = ? AND kind = 'access' ORDER BY expires_at DESC, rowid DESC LIMIT -1 OFFSET ?)`)
      .run(family, MAX_ACCESS_PER_FAMILY);
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refresh, scope: "bitdrum" };
  }

  private cleanup(): void {
    this.db.prepare("DELETE FROM tokens WHERE expires_at <= ?").run(now());
    this.db.prepare("DELETE FROM codes WHERE expires_at <= ?").run(now());
    this.db.prepare("DELETE FROM token_families WHERE expires_at <= ?").run(now());
    this.db.prepare("DELETE FROM token_issuance WHERE window_start <= ?").run(now() - 3600);
  }

  private trimFamilies(userId: string): void {
    const old = this.db.prepare(`SELECT family FROM token_families WHERE user_id = ?
      ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?`).all(userId, MAX_FAMILIES_PER_USER) as Array<{ family: string }>;
    for (const row of old) this.revokeFamily(row.family);
  }

  private allowIssue(userId: string): boolean {
    const row = this.db.prepare("SELECT window_start, hits FROM token_issuance WHERE user_id = ?").get(userId) as
      { window_start: number; hits: number } | undefined;
    if (row && row.window_start > now() - 3600 && row.hits >= USER_ISSUES_PER_HOUR) return false;
    this.db.prepare(`INSERT INTO token_issuance VALUES (?, ?, 1) ON CONFLICT(user_id) DO UPDATE SET
      window_start = CASE WHEN window_start <= ? THEN excluded.window_start ELSE window_start END,
      hits = CASE WHEN window_start <= ? THEN 1 ELSE hits + 1 END`).run(userId, now(), now() - 3600, now() - 3600);
    return true;
  }

  userForAccess(token: string): string | undefined {
    const row = this.db
      .prepare("SELECT user_id FROM tokens WHERE token_hash = ? AND kind = 'access' AND expires_at > ?")
      .get(hash(token), now()) as { user_id: string } | undefined;
    return row?.user_id;
  }

  /**
   * Refresh tokens rotate: the presented one is marked used and kept until
   * it expires. Presenting a used one again means two parties hold the
   * chain, so the whole family is revoked (audit M2), unless it's an
   * immediate retry of the same rotation.
   */
  rotate(token: string, clientId: string): TokenResult {
    return this.db.transaction((): TokenResult => {
      this.cleanup();
      const row = this.db
        .prepare("SELECT family, used_at FROM tokens WHERE token_hash = ? AND client_id = ? AND kind = 'refresh' AND expires_at > ?")
        .get(hash(token), clientId, now()) as { family: string; used_at: number | null } | undefined;
      if (!row) return { kind: "invalid" };
      const family = this.db.prepare("SELECT * FROM token_families WHERE family = ? AND client_id = ?").get(row.family, clientId) as FamilyRow | undefined;
      if (!family) return { kind: "invalid" };
      if (row.used_at !== null) {
        if (now() - row.used_at > REUSE_GRACE) this.revokeFamily(row.family);
        return { kind: "invalid" };
      }
      // Retain every unexpired reuse marker. Reconnecting at the lifetime cap
      // bounds storage without silently forgetting a stolen refresh token.
      if (family.rotations >= MAX_ROTATIONS_PER_FAMILY) {
        this.revokeFamily(row.family);
        return { kind: "invalid" };
      }
      const freshWindow = family.window_start <= now() - 3600;
      if ((!freshWindow && family.window_hits >= FAMILY_REFRESHES_PER_HOUR) || !this.allowIssue(family.user_id)) return { kind: "limited" };
      this.db.prepare(`UPDATE token_families SET rotations = rotations + 1, window_start = ?, window_hits = ? WHERE family = ?`)
        .run(freshWindow ? now() : family.window_start, freshWindow ? 1 : family.window_hits + 1, row.family);
      this.db.prepare("UPDATE tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL").run(now(), hash(token));
      return { kind: "ok", tokens: this.insertPair(clientId, family.user_id, row.family) };
    }).immediate();
  }

  /** Revokes the family a token belongs to (RFC 7009). Unknown tokens are ignored. */
  revoke(token: string): void {
    const row = this.db.prepare("SELECT family FROM tokens WHERE token_hash = ?").get(hash(token)) as { family: string | null } | undefined;
    if (!row) return;
    if (row.family) this.revokeFamily(row.family);
    else this.db.prepare("DELETE FROM tokens WHERE token_hash = ?").run(hash(token));
  }

  private revokeFamily(family: string): void {
    this.db.prepare("DELETE FROM tokens WHERE family = ?").run(family);
    this.db.prepare("DELETE FROM token_families WHERE family = ?").run(family);
  }

  /** Signs a user out of every connected app. */
  revokeUser(userId: string): number {
    return this.db.transaction(() => {
      this.db.prepare("UPDATE auth_epoch SET epoch = epoch + 1 WHERE id = 1").run();
      this.db.prepare("INSERT INTO revocations VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET epoch = excluded.epoch").run(userId, this.authorizationEpoch());
      this.db.prepare("DELETE FROM codes WHERE user_id = ?").run(userId);
      this.db.prepare("DELETE FROM token_families WHERE user_id = ?").run(userId);
      return this.db.prepare("DELETE FROM tokens WHERE user_id = ?").run(userId).changes;
    })();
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
  /** Optional peer limiter, in addition to the server-wide and authenticated limits. */
  allowToken?: (req: http.IncomingMessage) => boolean;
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
  private tokenWindow = 0;
  private tokenRequests = 0;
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
    if (req.method === "OPTIONS" && (p.startsWith("/.well-known/") || p === "/register" || p === "/token" || p === "/revoke")) {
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
        revocation_endpoint: `${o}/revoke`,
        revocation_endpoint_auth_methods_supported: ["none"],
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
    if (p === "/token" && req.method === "POST") {
      if (this.tokenWindow <= now() - 3600) {
        this.tokenWindow = now();
        this.tokenRequests = 0;
      }
      if (this.tokenRequests >= TOKEN_REQUESTS_PER_HOUR || (this.opts.allowToken && !this.opts.allowToken(req))) {
        return tokenLimited(res);
      }
      this.tokenRequests++;
      return this.token(req, res);
    }
    if (p === "/revoke" && req.method === "POST") {
      // RFC 7009: holding a token is enough to revoke it, and the answer never says whether it existed.
      const params = await formOrJson(req);
      const token = params.get("token");
      if (token) this.store.revoke(token);
      res.writeHead(200, { "Cache-Control": "no-store", ...CORS }).end();
      return true;
    }
    return false;
  }

  /** Signs a user out of every app connected over OAuth. */
  revokeUser(userId: string): number {
    return this.store.revokeUser(userId);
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
      // Set by the passkey page once this browser has had a wallet (see rememberWallet there).
      const returning = /(?:^|;\s*)bd_wallet=1(?:;|$)/.test(req.headers.cookie ?? "");
      return page(res, 200, consentPage(app, client.client_name, params, csrf, returning));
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
    const startedAtEpoch = this.store.authorizationEpoch();
    const finish = (userId: string) => ({
      redirect: back({
        code: this.store.addCode({ client_id: clientId, user_id: userId, redirect_uri: redirectUri, code_challenge: challenge, expires_at: now() + CODE_TTL }, startedAtEpoch),
      }),
      to: label,
    });
    // The browser that saw this consent screen is the only one that can finish the sign-in.
    const browser = markBrowser(req, res, this.opts.origin);
    const next = choice === "signin" ? await this.opts.hub.signin(finish, label, browser) : await this.opts.hub.signup((id) => finish(id), label, browser);
    res.writeHead(303, { Location: next }).end();
    return true;
  }

  private async token(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    let params: URLSearchParams;
    try {
      params = await formOrJson(req);
    } catch {
      json(res, 400, { error: "invalid_request", error_description: "Body must be a form or JSON." });
      return true;
    }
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
      const issued = this.store.issue(clientId, code.user_id);
      if (issued.kind === "limited") return tokenLimited(res);
      if (issued.kind !== "ok") throw new Error("Token issuance failed");
      json(res, 200, issued.tokens);
      return true;
    }
    if (grant === "refresh_token") {
      const rotated = this.store.rotate(params.get("refresh_token") ?? "", clientId);
      if (rotated.kind === "limited") return tokenLimited(res);
      if (rotated.kind !== "ok") {
        json(res, 400, { error: "invalid_grant", error_description: "Refresh token is invalid, expired or already used. Reconnect Bitdrum." });
        return true;
      }
      json(res, 200, rotated.tokens);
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

async function formOrJson(req: http.IncomingMessage): Promise<URLSearchParams> {
  const raw = await readBody(req);
  if (!(req.headers["content-type"] ?? "").includes("application/json")) return new URLSearchParams(raw);
  const body = JSON.parse(raw || "{}") as Record<string, unknown>;
  return new URLSearchParams(Object.entries(body).filter((e): e is [string, string] => typeof e[1] === "string"));
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...CORS }).end(JSON.stringify(body));
}

function tokenLimited(res: http.ServerResponse): true {
  res.setHeader("Retry-After", "3600");
  json(res, 429, { error: "slow_down", error_description: "Too many token requests. Try again in an hour." });
  return true;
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
      "X-Content-Type-Options": "nosniff",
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
function consentPage(app: ReturnType<typeof appFor>, claimedName: string | null, params: URLSearchParams, csrf: string, returning = false): string {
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
<p>It can check your balance and request payments. Your existing limits and trusted-payee settings apply: if you enabled auto-approval, it can pay those payees within your limits. Other payments need your passkey.</p>
${where}
${returning ? `<p class="dest">You've used Bitdrum in this browser. Sign in to open your wallet: creating another gives you a new, empty address.</p>` : ""}
<form method="post" action="/authorize">${hidden}
${returning
    ? `<button class="btn btn-block btn-primary" name="choice" value="signin">Sign in to my wallet</button>
<button class="btn btn-block btn-secondary" name="choice" value="signup">Create a separate new wallet</button>`
    : `<button class="btn btn-block btn-primary" name="choice" value="signup">Create my wallet</button>
<button class="btn btn-block btn-secondary" name="choice" value="signin">I have a wallet: sign in</button>`}
<button class="btn btn-block btn-quiet" name="choice" value="cancel">Cancel</button>
</form>
<small>Experimental: use small amounts. Your keys come from your passkey; while your wallet is unlocked, Bitdrum's server holds them in memory to make payments.</small>
</main></body></html>`;
}

function errorPage(message: string): string {
  return `<!doctype html><html lang="en"><head>${HEAD}
<title>Bitdrum</title></head><body><main>${BRAND}<h1>Can't connect</h1><p>${esc(message)}</p></main></body></html>`;
}
