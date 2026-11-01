import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { ApprovalCodes } from "../src/approvals.js";
import { loadConfig } from "../src/config.js";
import { Store, now } from "../src/db/index.js";
import { clientAddress, hourlyLimiter, trustedProxyIps } from "../src/http.js";
import { PasskeyBridge } from "../src/passkey/bridge.js";
import { createRuntime } from "../src/runtime.js";
import { createServer } from "../src/server.js";

const req = (headers: Record<string, string>, remote = "10.0.0.1") => ({ headers, socket: { remoteAddress: remote } }) as unknown as http.IncomingMessage;

describe("rate limits (audit M3, M9)", () => {
  it("trusts forwarded addresses only from an explicitly configured proxy", () => {
    expect(clientAddress(req({ "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "1.2.3.4, 203.0.113.9" }))).toBe("10.0.0.1");
    expect(clientAddress(req({ "cf-connecting-ip": "203.0.113.9" }), ["10.0.0.1"])).toBe("203.0.113.9");
    expect(clientAddress(req({ "cf-connecting-ip": "203.0.113.9" }), ["10.0.0.2"])).toBe("10.0.0.1");
    expect(clientAddress(req({ "cf-connecting-ip": "not an ip", "x-forwarded-for": "1.2.3.4" }), ["10.0.0.1"])).toBe("10.0.0.1");
    expect(clientAddress(req({}))).toBe("10.0.0.1");
    expect(clientAddress(req({}, "::ffff:10.0.0.1"))).toBe("10.0.0.1");
    expect(trustedProxyIps(" 10.0.0.1,::ffff:10.0.0.1,::1 ")).toEqual(["10.0.0.1", "::1"]);
    expect(() => trustedProxyIps("10.0.0.0/8")).toThrow(/IP addresses/);
    expect(() => trustedProxyIps("proxy.example")).toThrow(/IP addresses/);
  });

  it("caps each address, and everyone together however addresses are spoofed", () => {
    const allow = hourlyLimiter(2, 5);
    expect([1, 2, 3].map(() => allow(req({ "cf-connecting-ip": "198.51.100.1" })))).toEqual([true, true, false]);
    expect(allow(req({ "cf-connecting-ip": "198.51.100.2", "x-forwarded-for": "9.9.9.1" }))).toBe(false);
    const spoofed = Array.from({ length: 6 }, (_, i) => allow(req({}, `9.9.9.${i}`)));
    expect(spoofed).toEqual([true, true, true, false, false, false]);
  });

  it("limits tool calls per wallet, across sessions", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-rate-"));
    const rt = await createRuntime(loadConfig({ BITDRUM_HOME: home, BITDRUM_WALLET: "fake" }));
    const connect = async () => {
      const [a, b] = InMemoryTransport.createLinkedPair();
      await createServer(rt).connect(a);
      const client = new Client({ name: "test", version: "1" });
      await client.connect(b);
      return client;
    };
    try {
      const one = await connect();
      const two = await connect();
      for (let i = 0; i < 30; i++) expect((await (i % 2 ? one : two).callTool({ name: "wallet_status", arguments: {} })).isError).toBeFalsy();
      const limited = await one.callTool({ name: "wallet_status", arguments: {} });
      expect(limited.isError).toBe(true);
      expect(JSON.stringify(limited.content)).toContain("Too many requests");
      expect((await two.callTool({ name: "get_limits", arguments: {} })).isError).toBeFalsy(); // cheap calls still go through
    } finally {
      await rt.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("bounded state (audit M7, M8)", () => {
  it("forgets expired confirmation codes", async () => {
    const codes = new ApprovalCodes(0.05);
    codes.issue("a");
    expect(codes.has("a")).toBe(true);
    await new Promise((r) => setTimeout(r, 80));
    expect(codes.has("a")).toBe(false);
  });

  it("prunes unpaid quotes after a week and caps the audit log", () => {
    const store = new Store(":memory:");
    const quote = (id: string, created: number) =>
      store.insertQuote({
        id, payee_id: null, destination: "a@b.co", dest_type: "lightning_address", amount_sats: 1, amount_usd: null, currency: "sats", fee_sats: 0,
        btc_usd_rate: null, memo: null, payout_chain: null, payout_asset: null, payout_provider: null, payout_estimated_out: null,
        payout_service_fee: null, payout_fee_asset: null, created_at: created, expires_at: created + 300, status: "open",
      });
    quote("q_old", now() - 8 * 86_400);
    quote("q_new", now());
    const insert = store.db.prepare("INSERT INTO audit_log (tool, args_json, ok, result, created_at) VALUES ('t', '{}', 1, '', 0)");
    store.db.transaction(() => {
      for (let i = 0; i < 20_050; i++) insert.run();
    })();
    store.prune();
    expect(store.getQuote("q_old")).toBeUndefined();
    expect(store.getQuote("q_new")).toBeDefined();
    expect((store.db.prepare("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number }).n).toBe(20_000);
  });

  it("caps open long polls on a passkey page", async () => {
    const bridge = new PasskeyBridge({ rpName: "Bitdrum", userName: "Bitdrum", openBrowser: false });
    await bridge.start();
    const url = new URL(bridge.url);
    const headers = { "x-bitdrum-token": url.searchParams.get("t")! };
    const stop = new AbortController();
    try {
      const polls = Array.from({ length: 8 }, () => fetch(`${url.origin}/api/next`, { headers, signal: stop.signal }).catch(() => null));
      await new Promise((r) => setTimeout(r, 100));
      expect((await fetch(`${url.origin}/api/next`, { headers })).status).toBe(429);
      stop.abort();
      await Promise.all(polls);
    } finally {
      await bridge.stop();
    }
  });
});
