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
