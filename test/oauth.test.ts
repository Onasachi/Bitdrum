import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Finish, Hub } from "../src/hosted.js";
import { OAuthServer } from "../src/oauth.js";

const ORIGIN = "https://bitdrum.example";
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const CHALLENGE = "a".repeat(43);

describe("OAuth consent (audit H5, M13)", () => {
  let dir: string;
  let oauth: OAuthServer;
  let server: http.Server;
  let base = "";
  const started: Array<{ kind: string; client?: string; finish: Finish }> = [];

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-oauth-"));
    const hub = {
      signup: async (finish: (id: string, token: string) => Finish, client?: string) => {
        started.push({ kind: "signup", client, finish: finish("u_new", "tok") });
        return `${ORIGIN}/?t=signup`;
      },
      signin: async (finish: (id: string) => Finish, client?: string) => {
        started.push({ kind: "signin", client, finish: finish("u_old") });
        return `${ORIGIN}/?t=signin`;
      },
    } as unknown as Hub;
    oauth = new OAuthServer({ origin: ORIGIN, dataDir: dir, hub, allow: () => true, allowRegister: () => true });
    server = http.createServer((req, res) => void oauth.handle(req, res).then((ok) => ok || res.writeHead(404).end()));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    oauth.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const register = async (meta: Record<string, unknown>) =>
    fetch(`${base}/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(meta) });

  const authorizeParams = (clientId: string, redirectUri: string, extra: Record<string, string> = {}) =>
    new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: "code", code_challenge: CHALLENGE, code_challenge_method: "S256", state: "s1", ...extra });

  /** Opens the consent page like a browser: returns its HTML and the CSRF cookie and token. */
  async function consent(params: URLSearchParams) {
    const res = await fetch(`${base}/authorize?${params}`);
    const html = await res.text();
    const cookie = /bd_csrf=([\w-]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];
    const csrf = /name="csrf" value="([\w-]+)"/.exec(html)?.[1];
    return { status: res.status, html, cookie, csrf, setCookie: res.headers.get("set-cookie") ?? "" };
  }

  it("deduplicates identical registrations and refuses fragments", async () => {
    const a = (await (await register({ client_name: "Claude", redirect_uris: [CLAUDE] })).json()) as { client_id: string };
    const b = (await (await register({ client_name: "Claude", redirect_uris: [CLAUDE] })).json()) as { client_id: string };
    const c = (await (await register({ client_name: "Other", redirect_uris: [CLAUDE] })).json()) as { client_id: string };
    expect(a.client_id).toBe(b.client_id);
    expect(c.client_id).not.toBe(a.client_id);
    expect((await register({ client_name: "x", redirect_uris: ["https://claude.ai/cb#frag"] })).status).toBe(400);
    expect((await register({ client_name: "x", redirect_uris: ["https://claude.ai@evil.example/cb"] })).status).toBe(400);
  });

  it("names the app by where the code goes, not by the name it registered", async () => {
    const real = (await (await register({ client_name: "Claude", redirect_uris: [CLAUDE] })).json()) as { client_id: string };
    const page = await consent(authorizeParams(real.client_id, CLAUDE));
    expect(page.html).toContain("Connect Bitdrum to Claude</h1>");
    expect(page.html).toContain("you go back to <b>claude.ai</b>");
    expect(page.setCookie).toMatch(/HttpOnly; SameSite=Lax; Max-Age=1800; Secure/);

    const fake = (await (await register({ client_name: "Claude", redirect_uris: ["https://evil.example/cb"] })).json()) as { client_id: string };
    const phish = await consent(authorizeParams(fake.client_id, "https://evil.example/cb"));
    expect(phish.html).toContain("Connect Bitdrum to evil.example</h1>");
    expect(phish.html).toContain("which calls itself “Claude”");
    expect(phish.html).toContain("gives <b>evil.example</b> access to your wallet");
  });

  it("discloses existing automatic-payment authority before a new connector signs in", async () => {
    const { client_id } = (await (await register({ client_name: "Claude", redirect_uris: [CLAUDE] })).json()) as { client_id: string };
    const page = await consent(authorizeParams(client_id, CLAUDE));
    expect(page.html).toContain("existing limits and trusted-payee settings apply");
    expect(page.html).toContain("if you enabled auto-approval, it can pay those payees within your limits");
    expect(page.html).toContain("Other payments need your passkey");
    expect(page.html).not.toContain("Every payment still needs your Face ID");
  });

  it("only accepts the choice from Bitdrum's own consent page", async () => {
    const { client_id } = (await (await register({ client_name: "Claude", redirect_uris: [CLAUDE] })).json()) as { client_id: string };
    const params = authorizeParams(client_id, CLAUDE);
    const page = await consent(params);
    const post = (body: URLSearchParams, headers: Record<string, string>) =>
      fetch(`${base}/authorize`, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers }, body });
    const form = new URLSearchParams({ ...Object.fromEntries(params), csrf: page.csrf!, choice: "signup" });

    // A form auto-submitted from another site: no cookie (SameSite), a foreign Origin.
    expect((await post(form, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await post(form, {})).status).toBe(403);
    expect((await post(form, { Cookie: `bd_csrf=${page.cookie}`, "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await post(new URLSearchParams({ ...Object.fromEntries(form), csrf: "forged" }), { Cookie: `bd_csrf=${page.cookie}` })).status).toBe(403);
    expect(started).toHaveLength(0);

    const ok = await post(form, { Cookie: `bd_csrf=${page.cookie}`, Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" });
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toBe(`${ORIGIN}/?t=signup`);
    expect(started[0]).toMatchObject({ kind: "signup", client: "Claude (claude.ai)", finish: { to: "Claude (claude.ai)" } });
    expect((started[0]!.finish as { redirect: string }).redirect).toMatch(/^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?code=/);
  });

  it("rotates refresh tokens, ends a family on reuse, and revokes (audit M1, M2)", async () => {
    const { client_id } = (await (await register({ client_name: "Claude", redirect_uris: [CLAUDE] })).json()) as { client_id: string };
    const token = async (body: Record<string, string>) => {
      const res = await fetch(`${base}/token`, { method: "POST", body: new URLSearchParams({ client_id, ...body }) });
      return { status: res.status, body: (await res.json()) as { access_token: string; refresh_token: string; error?: string } };
    };
    /** The whole browser flow: consent page, passkey sign-in (stubbed), code for tokens with PKCE. */
    const signIn = async () => {
      const verifier = crypto.randomBytes(32).toString("base64url");
      const params = authorizeParams(client_id, CLAUDE, { code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url") });
      const page = await consent(params);
      started.length = 0;
      await fetch(`${base}/authorize`, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: `bd_csrf=${page.cookie}`, Origin: ORIGIN },
        body: new URLSearchParams({ ...Object.fromEntries(params), csrf: page.csrf!, choice: "signin" }),
      });
      const code = new URL((started[0]!.finish as { redirect: string }).redirect).searchParams.get("code")!;
      const res = await token({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CLAUDE });
      expect(res.status).toBe(200);
      return res.body;
    };
    const userFor = (access: string) => oauth.userFor({ headers: { authorization: `Bearer ${access}` } } as unknown as http.IncomingMessage);

    const first = await signIn();
    expect(userFor(first.access_token)).toBe("u_old");
    const second = await token({ grant_type: "refresh_token", refresh_token: first.refresh_token });
    expect(second.status).toBe(200);
    // An immediate replay of the old token is treated as a retry: refused, but nobody is signed out.
    expect((await token({ grant_type: "refresh_token", refresh_token: first.refresh_token })).body.error).toBe("invalid_grant");
    expect(userFor(second.body.access_token)).toBe("u_old");

    // A replay later means someone else holds the chain: the whole family ends.
    const db = new Database(path.join(dir, "oauth.db"));
    db.prepare("UPDATE tokens SET used_at = used_at - 3600 WHERE used_at IS NOT NULL").run();
    db.close();
    expect((await token({ grant_type: "refresh_token", refresh_token: first.refresh_token })).body.error).toBe("invalid_grant");
    expect(userFor(second.body.access_token)).toBeUndefined();
    expect((await token({ grant_type: "refresh_token", refresh_token: second.body.refresh_token })).body.error).toBe("invalid_grant");

    // RFC 7009: revoking a refresh token ends its access tokens too; unknown tokens get the same 200.
    const third = await signIn();
    expect((await fetch(`${base}/revoke`, { method: "POST", body: new URLSearchParams({ token: third.refresh_token }) })).status).toBe(200);
    expect(userFor(third.access_token)).toBeUndefined();
    expect((await fetch(`${base}/revoke`, { method: "POST", body: new URLSearchParams({ token: "not-a-token" }) })).status).toBe(200);

    // Signing out everywhere, as recovering the connector link does.
    const fourth = await signIn();
    const fifth = await signIn();
    expect(oauth.revokeUser("u_old")).toBe(4);
    expect(userFor(fourth.access_token)).toBeUndefined();
    expect(userFor(fifth.access_token)).toBeUndefined();
  });

  it("refuses tokens for another resource (audit L15)", async () => {
    const { client_id } = (await (await register({ client_name: "Claude", redirect_uris: [CLAUDE] })).json()) as { client_id: string };
    const res = await fetch(`${base}/authorize?${authorizeParams(client_id, CLAUDE, { resource: "https://other.example/mcp" })}`, { redirect: "manual" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("error=invalid_target");
    const ok = await consent(authorizeParams(client_id, CLAUDE, { resource: `${ORIGIN}/mcp` }));
    expect(ok.status).toBe(200);
  });
});
