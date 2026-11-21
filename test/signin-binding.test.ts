import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import type { Hub } from "../src/hosted.js";
import { serveHttp } from "../src/http.js";
import { PasskeyBridge, markBrowser } from "../src/passkey/bridge.js";

const ORIGIN = "https://bitdrum.example";
const COOKIE = "__Host-bd_browser";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0)) await clean();
});

async function server() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-binding-"));
  const { server: srv, hub } = await serveHttp(loadConfig({ BITDRUM_HOME: home }), { port: 0, host: "127.0.0.1", origin: ORIGIN, maxActive: 5, idleMs: 60_000 });
  cleanups.push(async () => {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
    await (hub as Hub).shutdown();
    fs.rmSync(home, { recursive: true, force: true });
  });
  return `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
}

const browserCookieOf = (res: Response) => new RegExp(`${COOKIE}=([\\w-]{43})`).exec(res.headers.get("set-cookie") ?? "")?.[1];

/** Passes the consent screen the way any client can, and returns the sign-in link and the cookie it was given. */
async function consent(base: string, choice: "signin" | "signup", redirect = "https://attacker.example/cb") {
  const reg = (await (await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [redirect], client_name: "Claude" }) })).json()) as { client_id: string };
  const verifier = crypto.randomBytes(32).toString("base64url");
  const params = new URLSearchParams({ client_id: reg.client_id, redirect_uri: redirect, response_type: "code", code_challenge_method: "S256", code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"), state: "s" });
  const page = await fetch(`${base}/authorize?${params}`);
  const html = await page.text();
  const csrfCookie = /bd_csrf=([\w-]+)/.exec(page.headers.get("set-cookie") ?? "")![1]!;
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
  const post = await fetch(`${base}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: `bd_csrf=${csrfCookie}` },
    body: new URLSearchParams({ ...Object.fromEntries(params), csrf, choice }),
  });
  expect(post.status).toBe(303);
  return { token: new URL(post.headers.get("location")!).searchParams.get("t")!, browser: browserCookieOf(post)!, setCookie: post.headers.get("set-cookie")! };
}

const open = (base: string, token: string, cookie?: string) => fetch(`${base}/?t=${token}`, { headers: cookie ? { cookie } : {} });
const poll = (base: string, token: string, cookie?: string) => fetch(`${base}/api/next`, { headers: { "x-bitdrum-token": token, "x-bitdrum-page": "page-1", ...(cookie ? { cookie } : {}) } });

describe("a sign-in link", () => {
  for (const choice of ["signin", "signup"] as const) {
    it(`from the consent screen (${choice}) works only in the browser that passed it`, async () => {
      const base = await server();
      const { token, browser, setCookie } = await consent(base, choice);
      expect(browser).toBeTruthy();
      expect(setCookie).toMatch(/Path=\//);
      expect(setCookie).toMatch(/HttpOnly/);
      expect(setCookie).toMatch(/SameSite=Lax/);
      expect(setCookie).toMatch(/Secure/);

      // The attack: the link alone, in the victim's browser. No prompt, so no passkey tap can send a code anywhere.
      for (const cookie of [undefined, `${COOKIE}=${crypto.randomBytes(32).toString("base64url")}`, `bd_browser=${browser}`]) {
        const page = await open(base, token, cookie);
        expect(page.status).toBe(403);
        expect(await page.text()).toContain("only works where it started");
        const job = await poll(base, token, cookie);
        expect(job.status).toBe(403);
        expect(await job.text()).not.toContain("claim");
      }
      const result = await fetch(`${base}/api/result`, { method: "POST", headers: { "x-bitdrum-token": token, "content-type": "application/json" }, body: JSON.stringify({ id: "x", claim: "y", ok: true, value: null }) });
      expect(result.status).toBe(403);

      // The browser that started it carries on.
      const own = `${COOKIE}=${browser}`;
      expect((await open(base, token, own)).status).toBe(200);
      const job = (await (await poll(base, token, own)).json()) as { id: string; method: string };
      expect(job.id).toEqual(expect.any(String));
      expect(["approve", "createPasskey"]).toContain(job.method);
    });
  }

  for (const route of ["/signin", "/start"]) {
    it(`from the home page (${route}) is bound the same way`, async () => {
      const base = await server();
      const post = await fetch(`${base}${route}`, { method: "POST", redirect: "manual" });
      expect(post.status).toBe(303);
      const token = new URL(post.headers.get("location")!).searchParams.get("t")!;
      expect((await open(base, token)).status).toBe(403);
      expect((await open(base, token, `${COOKIE}=${browserCookieOf(post)}`)).status).toBe(200);
    });
  }

  it("keeps one id per browser, so a second tab doesn't cancel the first", async () => {
    const base = await server();
    const first = await fetch(`${base}/signin`, { method: "POST", redirect: "manual" });
    const id = browserCookieOf(first)!;
    const second = await fetch(`${base}/signin`, { method: "POST", redirect: "manual", headers: { cookie: `other=1; ${COOKIE}=${id}` } });
    expect(browserCookieOf(second)).toBe(id);
    for (const r of [first, second]) {
      expect((await open(base, new URL(r.headers.get("location")!).searchParams.get("t")!, `${COOKIE}=${id}`)).status).toBe(200);
    }
  });
});

describe("markBrowser", () => {
  const mark = (origin: string, cookie?: string) => {
    let header = "";
    const id = markBrowser({ headers: cookie ? { cookie } : {} } as http.IncomingMessage, { setHeader: (_k: string, v: string) => { header = v; } } as unknown as http.ServerResponse, origin);
    return { id, header };
  };

  it("makes a cookie only this exact https origin can set", () => {
    const { id, header } = mark(ORIGIN);
    expect(id).toMatch(/^[\w-]{43}$/);
    expect(header).toBe(`__Host-bd_browser=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600; Secure`);
  });

  it("works on http://localhost, where a Secure cookie isn't an option", () => {
    const { id, header } = mark("http://localhost:8787");
    expect(header).toBe(`bd_browser=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600`);
  });

  it("replaces a malformed value instead of trusting it", () => {
    for (const junk of ["x", "a b", `${"a".repeat(42)}!`, "a".repeat(44)]) {
      expect(mark(ORIGIN, `__Host-bd_browser=${junk}`).id).not.toBe(junk);
    }
    const real = crypto.randomBytes(32).toString("base64url");
    expect(mark(ORIGIN, `__Host-bd_browser=${real}`).id).toBe(real);
  });
});

describe("a bound bridge", () => {
  it("opens up once the sign-in is over, so later approval links work on any device", async () => {
    const bridge = new PasskeyBridge({ rpName: "Bitdrum", userName: "Bitdrum", origin: ORIGIN });
    cleanups.push(() => bridge.stop());
    bridge.bind("flow", "the-browser-id");
    const status = async () => {
      let code = 0;
      const res = {
        writeHead(s: number) { code = s; return this; },
        end() { return this; },
      } as unknown as http.ServerResponse;
      await bridge.handle({ url: `/?t=${bridge.sessionToken}`, method: "GET", headers: {} } as http.IncomingMessage, res);
      return code;
    };
    expect(await status()).toBe(403);
    bridge.release("another-flow");
    expect(await status()).toBe(403);
    bridge.release("flow");
    expect(await status()).toBe(200);
  });
});
