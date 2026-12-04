import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import type { Hub } from "../src/hosted.js";
import { serveHttp } from "../src/http.js";
import { WalletSession } from "../src/runtime.js";
import type { WalletProvider } from "../src/wallet/types.js";
import type http from "node:http";

const SECRET = "owner-secret-for-tests-0123456789";

describe("hosted HTTP server hardening (audit M14, L3, L5, L13)", () => {
  let home: string;
  let server: http.Server;
  let hub: Hub;
  let base = "";

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-http-"));
    ({ server, hub } = await serveHttp(loadConfig({ BITDRUM_HOME: home, BITDRUM_WALLET: "fake" }), {
      port: 0,
      origin: "https://bitdrum.example",
      ownerSecret: SECRET,
      maxActive: 5,
      idleMs: 60_000,
    }));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await hub.shutdown();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("serves a privacy policy that says what the law requires, with no scripts", async () => {
    const res = await fetch(`${base}/privacy`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("script-src 'none'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(html).not.toContain("<script");
    // Section 27 of the Nigeria Data Protection Act: who, why and on what basis, recipients, rights, retention, complaints, automated decisions.
    for (const required of ["Cracked Studios", "Kaduna, Nigeria", "supports@crackedstudios.xyz", "Legal basis", "Who receives your data", "Your rights", "How long we keep it", "Nigeria Data Protection Commission", "Automated decisions"]) {
      expect(html).toContain(required);
    }
    expect((await fetch(`${base}/privacy`, { method: "HEAD" })).status).toBe(200);
  });

  it("names every cookie Bitdrum sets", async () => {
    const html = await (await fetch(`${base}/privacy`)).text();
    const page = fs.readFileSync("src/passkey/page.html", "utf8");
    const named = [/const CSRF_COOKIE = "(\w+)"/.exec(fs.readFileSync("src/oauth.ts", "utf8"))![1]!, /"(__Host-\w+)"/.exec(fs.readFileSync("src/passkey/bridge.ts", "utf8"))![1]!, /document\.cookie = `(\w+)=/.exec(page)![1]!];
    expect(named).toEqual(["bd_csrf", "__Host-bd_browser", "bd_wallet"]);
    for (const cookie of named) expect(html).toContain(`<code>${cookie}</code>`);
  });

  it("shows the cookie and privacy notice at the top of the home page", async () => {
    const html = await (await fetch(`${base}/`)).text();
    expect(html.indexOf('class="cookie-note"')).toBeLessThan(html.indexOf('class="site-header"'));
    expect(html).toContain('href="/privacy#cookies"');
    expect(html).toContain('<a href="/privacy">Privacy policy</a>');
  });

  it("serves the landing page with a CSP that allows exactly its own script", async () => {
    const res = await fetch(`${base}/`);
    const html = await res.text();
    const csp = res.headers.get("content-security-policy") ?? "";
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
    expect(csp).toContain(`script-src 'sha256-${crypto.createHash("sha256").update(script).digest("base64")}'`);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(html).toContain("https://bitdrum.example/mcp");
    // Solana is mainnet only, and the page promises it only where it's on.
    expect(html).not.toContain("Check a Solana token");
    expect(html).not.toContain("<!--solana-->");
    const source = fs.readFileSync("src/web/landing.html", "utf8");
    expect(source.split("<!--solana-->").length).toBe(source.split("<!--/solana-->").length);
  });

  it("puts the same headers on notice pages", async () => {
    const res = await fetch(`${base}/nowhere`);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-security-policy")).toContain("script-src 'none'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });

  it("answers malformed MCP bodies with a parse error, not internals", async () => {
    const res = await fetch(`${base}/mcp/${SECRET}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: -32700, message: "Parse error" } });
    expect((await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: "Bearer nope" } })).status).toBe(401);
  });
});

describe("settings and sessions (audit L1, L12)", () => {
  it("refuses a partner fee that isn't a sane percentage", () => {
    expect(() => loadConfig({ BITDRUM_PARTNER_FEE_PCT: "abc" })).toThrow(/percentage from 0 to 10/);
    expect(() => loadConfig({ BITDRUM_PARTNER_FEE_PCT: "50" })).toThrow(/percentage from 0 to 10/);
    expect(loadConfig({ BITDRUM_PARTNER_FEE_PCT: "0.5" }).partnerFeePct).toBe(0.5);
  });

  it("closes a wallet that finishes unlocking after its session closed", async () => {
    let closedWallet = false;
    let finish!: (w: WalletProvider) => void;
    const session = new WalletSession(
      () => new Promise<WalletProvider>((resolve) => (finish = resolve)),
      () => "unlock it",
      5_000,
    );
    const pending = session.get().catch((e: Error) => e);
    await session.close();
    finish({ close: async () => void (closedWallet = true) } as WalletProvider);
    expect(String(await pending)).toMatch(/closed/);
    expect(closedWallet).toBe(true);
    await expect(session.get()).rejects.toThrow(/closed/);
  });
});
