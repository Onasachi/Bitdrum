import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Hub } from "../src/hosted.js";
import { OAuthServer } from "../src/oauth.js";

const ORIGIN = "https://bitdrum.example";
const REDIRECT = "https://client.example/callback";
const digest = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
const fixtures: Array<{ server: OAuthServer; db: Database.Database; dir: string }> = [];
let clock = 2_000_000_000;

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    fixture.server.close();
    fixture.db.close();
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

async function request(server: OAuthServer, pathname: string, params: Record<string, string>, extraHeaders: Record<string, string> = {}) {
  const req = Object.assign(Readable.from([Buffer.from(new URLSearchParams(params).toString())]), {
    url: pathname, method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...extraHeaders },
  }) as unknown as http.IncomingMessage;
  let status = 200;
  let body = "";
  const headers: Record<string, string> = {};
  const res = {
    setHeader(key: string, value: string) { headers[key.toLowerCase()] = value; },
    writeHead(code: number, values: Record<string, string> = {}) { status = code; Object.assign(headers, values); return this; },
    end(value = "") { body += value; return this; },
  } as unknown as http.ServerResponse;
  await server.handle(req, res);
  return { status, headers, body: JSON.parse(body || "{}") as Record<string, string> };
}

async function fixture(allowToken?: () => boolean) {
  clock = 2_000_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => clock * 1000);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-oauth-bounds-"));
  const options = { origin: ORIGIN, dataDir: dir, hub: {} as Hub, allow: () => true, allowRegister: () => true, allowToken };
  const result = {
    dir,
    server: new OAuthServer(options),
    db: new Database(path.join(dir, "oauth.db")),
    reopen() { result.server.close(); result.server = new OAuthServer(options); },
  };
  fixtures.push(result);
  const clientId = "synthetic-client";
  result.db.prepare("INSERT INTO clients VALUES (?, ?, ?, ?)").run(clientId, "Synthetic", JSON.stringify([REDIRECT]), clock);
  const token = (params: Record<string, string>, headers?: Record<string, string>) => request(result.server, "/token", { client_id: clientId, ...params }, headers);
  // Model an already-approved passkey sign-in. All issuance/rotation uses the real HTTP handler.
  const signin = async (userId = "synthetic-user") => {
    const code = crypto.randomBytes(32).toString("base64url");
    const verifier = crypto.randomBytes(32).toString("base64url");
    result.db.prepare("INSERT INTO codes VALUES (?, ?, ?, ?, ?, ?)").run(digest(code), clientId, userId, REDIRECT,
      crypto.createHash("sha256").update(verifier).digest("base64url"), clock + 600);
    return token({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT });
  };
  const rotate = (refresh: string, headers?: Record<string, string>) => token({ grant_type: "refresh_token", refresh_token: refresh }, headers);
  const userFor = (access: string) => result.server.userFor({ headers: { authorization: `Bearer ${access}` } } as http.IncomingMessage);
  const count = (table: string, where = "1") => (result.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;
  return { ...result, current: result, signin, rotate, token, userFor, count };
}

describe("OAuth bounded token issuance", () => {
  it("throttles a refresh storm without consuming the current token or growing access rows", async () => {
    const f = await fixture();
    const first = await f.signin();
    expect(first.status).toBe(200);
    let current = first;
    for (let i = 0; i < 30; i++) {
      current = await f.rotate(current.body.refresh_token!);
      expect(current.status).toBe(200);
    }
    for (let i = 0; i < 970; i++) {
      const limited = await f.rotate(current.body.refresh_token!, { "cf-connecting-ip": `198.51.${i % 255}.${i % 256}` });
      expect(limited.status).toBe(429);
      expect(limited.headers["retry-after"]).toBe("3600");
    }
    expect(f.count("tokens")).toBe(33); // 31 refreshes, two overlapping access tokens.
    expect(f.count("tokens", "kind = 'access'")).toBe(2);
    expect(f.userFor(first.body.access_token!)).toBeUndefined();
    expect(f.userFor(current.body.access_token!)).toBe("synthetic-user");
    f.current.reopen();
    expect((await f.rotate(current.body.refresh_token!)).status).toBe(429);
    clock += 3600;
    const next = await f.rotate(current.body.refresh_token!);
    expect(next.status).toBe(200);
    expect(f.userFor(next.body.access_token!)).toBe("synthetic-user");
    // The oldest reuse marker was retained, including across a restart.
    expect((await f.rotate(first.body.refresh_token!)).body.error).toBe("invalid_grant");
    expect(f.userFor(next.body.access_token!)).toBeUndefined();
    expect(f.count("tokens")).toBe(0);
  });

  it("requires reconnecting at the family lifetime bound while retaining reuse detection", async () => {
    const f = await fixture();
    let current = await f.signin();
    for (let i = 0; i < 256; i++) {
      if (i > 0 && i % 30 === 0) clock += 3600;
      current = await f.rotate(current.body.refresh_token!);
      expect(current.status).toBe(200);
    }
    expect(f.count("tokens")).toBe(259);
    expect((await f.rotate(current.body.refresh_token!)).body.error).toBe("invalid_grant");
    expect(f.userFor(current.body.access_token!)).toBeUndefined();
    expect(f.count("tokens")).toBe(0);
    expect(f.count("token_families")).toBe(0);
    expect((await f.signin()).status).toBe(200);
  });

  it("bounds repeated sign-ins and rate limits a user across different families", async () => {
    const f = await fixture();
    const first = await f.signin();
    let current = first;
    for (let i = 1; i < 120; i++) {
      current = await f.signin();
      expect(current.status).toBe(200);
    }
    expect((await f.signin()).status).toBe(429);
    expect((await f.rotate(current.body.refresh_token!)).status).toBe(429);
    expect(f.count("token_families")).toBe(10);
    expect(f.count("tokens")).toBe(20);
    expect(f.userFor(first.body.access_token!)).toBeUndefined();
    expect(f.userFor(current.body.access_token!)).toBe("synthetic-user");
    clock += 3600;
    expect((await f.rotate(current.body.refresh_token!)).status).toBe(200);
  });

  it("rolls back the entire rotation if storing the new pair fails", async () => {
    const f = await fixture();
    const first = await f.signin();
    f.db.exec("CREATE TRIGGER fail_refresh BEFORE INSERT ON tokens WHEN NEW.kind = 'refresh' BEGIN SELECT RAISE(ABORT, 'synthetic disk failure'); END");
    await expect(f.rotate(first.body.refresh_token!)).rejects.toThrow("synthetic disk failure");
    expect(f.count("tokens")).toBe(2);
    expect(f.count("tokens", "used_at IS NOT NULL")).toBe(0);
    expect((f.db.prepare("SELECT rotations FROM token_families").get() as { rotations: number }).rotations).toBe(0);
    expect((f.db.prepare("SELECT hits FROM token_issuance").get() as { hits: number }).hits).toBe(1);
    f.db.exec("DROP TRIGGER fail_refresh");
    expect((await f.rotate(first.body.refresh_token!)).status).toBe(200);
  });

  it("allows only one successor for concurrent attempts to rotate the same token", async () => {
    const f = await fixture();
    const first = await f.signin();
    const attempts = await Promise.all([f.rotate(first.body.refresh_token!), f.rotate(first.body.refresh_token!)]);
    expect(attempts.map((result) => result.status).sort()).toEqual([200, 400]);
    const next = attempts.find((result) => result.status === 200)!;
    expect(f.userFor(next.body.access_token!)).toBe("synthetic-user");
    expect(f.count("tokens", "kind = 'refresh' AND used_at IS NULL")).toBe(1);
    expect(f.count("tokens")).toBe(4);
  });

  it("migrates ordinary legacy families, keeps reuse markers, and revokes oversized ones", async () => {
    const f = await fixture();
    const insert = f.db.prepare("INSERT INTO tokens (token_hash, kind, client_id, user_id, expires_at, family, used_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (let i = 0; i < 5; i++) insert.run(digest(`access-${i}`), "access", "synthetic-client", "ordinary", clock + 86400, "ordinary-family", null);
    insert.run(digest("old-refresh"), "refresh", "synthetic-client", "ordinary", clock + 86400, "ordinary-family", clock - 61);
    insert.run(digest("live-refresh"), "refresh", "synthetic-client", "ordinary", clock + 86400, "ordinary-family", null);
    for (let i = 0; i < 257; i++) insert.run(digest(`oversized-${i}`), "refresh", "synthetic-client", "oversized", clock + 86400, "oversized-family", clock - 61);
    f.current.reopen();
    expect(f.count("tokens", "family = 'oversized-family'")).toBe(0);
    expect(f.count("tokens", "family = 'ordinary-family' AND kind = 'access'")).toBe(2);
    expect(f.userFor("access-4")).toBe("ordinary");
    expect((await f.rotate("old-refresh")).body.error).toBe("invalid_grant");
    expect(f.userFor("access-4")).toBeUndefined();
    expect((await f.rotate("live-refresh")).body.error).toBe("invalid_grant");
  });

  it("cleans expired families and abandoned registrations while preserving live grants", async () => {
    const f = await fixture();
    const issued = await f.signin();
    const add = f.db.prepare("INSERT INTO clients VALUES (?, ?, ?, ?)");
    for (const id of ["abandoned", "live-code"]) add.run(id, id, JSON.stringify([REDIRECT]), clock - 31 * 86400);
    f.db.prepare("UPDATE clients SET created_at = ? WHERE client_id = 'synthetic-client'").run(clock - 31 * 86400);
    f.db.prepare("INSERT INTO codes VALUES (?, ?, ?, ?, ?, ?)").run(digest("synthetic-code"), "live-code", "ordinary", REDIRECT, "a".repeat(43), clock + 600);
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ redirect_uris: [REDIRECT], client_name: "New" }))]), {
      url: "/register", method: "POST", headers: { "content-type": "application/json" },
    }) as unknown as http.IncomingMessage;
    const res = { writeHead() { return this; }, end() { return this; } } as unknown as http.ServerResponse;
    await f.current.server.handle(req, res);
    expect(f.count("clients", "client_id = 'abandoned'")).toBe(0);
    expect(f.count("clients", "client_id IN ('live-code', 'synthetic-client')")).toBe(2);
    clock += 31 * 86400;
    expect((await f.rotate(issued.body.refresh_token!)).body.error).toBe("invalid_grant");
    expect(f.count("tokens")).toBe(0);
    expect(f.count("token_families")).toBe(0);
    expect(f.count("codes")).toBe(0);
    expect(f.count("token_issuance")).toBe(0);
  });

  it("enforces a standalone global endpoint cap and the optional peer limiter", async () => {
    const f = await fixture();
    for (let i = 0; i < 5000; i++) expect((await f.token({ grant_type: "unsupported" })).status).toBe(400);
    expect((await f.token({ grant_type: "unsupported" })).status).toBe(429);
    clock += 3600;
    expect((await f.token({ grant_type: "unsupported" })).status).toBe(400);
    const other = await fixture(() => false);
    expect((await other.signin()).status).toBe(429);
    expect(other.count("tokens")).toBe(0);
  });
});
