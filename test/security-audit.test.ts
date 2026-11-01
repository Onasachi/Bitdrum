/**
 * Regression coverage for the October 2026 audit findings.
 * All keys, accounts and funds here are synthetic. No network payments occur.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalCodes } from "../src/approvals.js";
import { loadConfig } from "../src/config.js";
import { Store, now } from "../src/db/index.js";
import { Hub, connectorPrompt } from "../src/hosted.js";
import { OAuthServer } from "../src/oauth.js";
import { PasskeyBridge } from "../src/passkey/bridge.js";
import { PasskeyKeys, checkApproval } from "../src/passkey/index.js";
import { PaymentService, type PasskeyApprover } from "../src/payments.js";
import { BreezWallet } from "../src/wallet/breez.js";
import { FakeWallet } from "../src/wallet/fake.js";
import type { Assertion } from "../src/passkey/webauthn.js";
import type { PaymentRef } from "../src/wallet/types.js";
import type { Prompt } from "../src/passkey/bridge.js";

const EVM = "0x52908400098527886E0F7030069857D2E4169EE7";
const SPARK = "sparkrt1pgss9uc9lnepkk4e";
const credential = Buffer.from([7, 7, 7]);
const digest = (v: Uint8Array | string) => crypto.createHash("sha256").update(v).digest();
const key = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const spki = key.publicKey.export({ format: "der", type: "spki" }).toString("base64");
const prf = digest("synthetic approval secret");
const dirs: string[] = [];
const stores: Store[] = [];
const hubs: Hub[] = [];
const oauths: OAuthServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const h of hubs.splice(0)) await h.shutdown();
  for (const o of oauths.splice(0)) o.close();
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function temp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-security-audit-"));
  dirs.push(d);
  return d;
}

function assertion(bridge: PasskeyBridge, challenge: Uint8Array): Assertion {
  const authenticatorData = Buffer.concat([digest(bridge.rpId), Buffer.from([5, 0, 0, 0, 0])]);
  const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: Buffer.from(challenge).toString("base64url"), origin: bridge.origin }));
  const signed = Buffer.concat([authenticatorData, digest(clientDataJSON)]);
  return { prf, credentialId: credential, authenticatorData, clientDataJSON, signature: crypto.sign("sha256", signed, key.privateKey) };
}

function setup(approver: PasskeyApprover = { approve: async () => {} }, autoApprove = true) {
  const store = new Store(":memory:");
  stores.push(store);
  const wallet = new FakeWallet({ balanceSats: 300_000, feeSats: 3 });
  const service = new PaymentService({ store, wallet: async () => wallet, approvalMode: "passkey", quoteTtlSecs: 300,
    codes: new ApprovalCodes(600), channels: [], passkey: approver, autoApprove });
  service.attachWallet(wallet);
  return { store, wallet, service };
}

describe("security audit: passkey authority", () => {
  it("A02: editable metadata alone cannot authorize an unverified wallet session", async () => {
    const dir = temp();
    const metaFile = path.join(dir, "passkey.json");
    const victimKey = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const meta = { version: 1, rpId: "bitdrum.example", label: "Bitdrum", credentialId: credential.toString("base64url"),
      approvalKeyHash: digest("victim-only-secret").toString("hex"), walletCheck: digest("victim-wallet-seed").toString("hex"),
      publicKeys: [victimKey.publicKey.export({ format: "der", type: "spki" }).toString("base64")], publicKeyAlg: -7 };
    fs.writeFileSync(metaFile, JSON.stringify(meta));
    const keys = new PasskeyKeys({ dataDir: dir, origin: "https://bitdrum.example", openBrowser: false });
    // Only replace the transport. The real metadata loader and verifier run.
    vi.spyOn(keys.bridge, "call").mockImplementation(async (_method, args) => {
      const challenge = Buffer.from((args[0] as { $b64: string }).$b64, "base64");
      return Object.fromEntries(Object.entries(assertion(keys.bridge, challenge)).map(([k, v]) => [k, { $b64: Buffer.from(v).toString("base64") }]));
    });
    await expect(keys.approve({ title: "Approve payment", action: "Approve" })).rejects.toThrow(/locked/);
    const t = setup({ approve: (p) => keys.approve(p) }, false);
    // The funded wallet remains the same; replace only its approval authority.
    fs.writeFileSync(metaFile, JSON.stringify({ ...meta, approvalKeyHash: digest(prf).toString("hex"), publicKeys: [spki] }));
    const q = await t.service.quote({ destination: SPARK, amount: 1000, currency: "sats" });
    await expect(t.service.pay(q.quote_id)).rejects.toThrow(/locked/);
    expect(t.wallet.sats).toBe(300_000);
    expect(t.wallet.sent).toHaveLength(0);
    expect(JSON.parse(fs.readFileSync(metaFile, "utf8")).walletCheck).toBe(meta.walletCheck);
  });

  it("A03: absent public keys fail closed even with the correct approval PRF", () => {
    const bridge = new PasskeyBridge({ rpName: "test", userName: "test", origin: "https://bitdrum.example" });
    const challenge = crypto.randomBytes(32);
    const forged = { ...assertion(bridge, challenge), signature: Buffer.from([1, 2, 3]) };
    const expected = { challenge, origin: bridge.origin, rpId: bridge.rpId };
    const record = { approvalKeyHash: digest(prf).toString("hex") };
    expect(() => checkApproval({ ...record, publicKeys: [spki], publicKeyAlg: -7 }, forged, expected)).toThrow(/signature isn't/);
    expect(() => checkApproval(record, forged, expected)).toThrow(/no verified public key/);
    expect(() => checkApproval(record, forged, expected)).toThrow(/no verified public key/);
  });
});

describe("security audit: money movement", () => {
  it("A04: changing a trusted payee's chain or asset requires another approval", async () => {
    let approvals = 0;
    const prompts: Prompt[] = [];
    const t = setup({ approve: async (prompt) => { approvals++; prompts.push(prompt); } });
    await t.service.addPayee("Recipient", EVM, undefined, { chain: "base", asset: "USDC" });
    await t.service.setLimits({ require_confirm_above: 2000, currency: "sats" });
    expect(JSON.stringify(prompts)).toContain("USDC on base");
    const before = approvals;
    const q = await t.service.quote({ payee: "Recipient", chain: "polygon", asset: "USDT", amount: 1500, currency: "sats" });
    expect(q.needs_human_approval).toBe(true);
    expect(await t.service.pay(q.quote_id)).toMatchObject({ status: "sent", approval: "passkey", payout: { chain: "polygon", asset: "USDT" } });
    expect(approvals).toBe(before + 1);
    const unchanged = await t.service.quote({ payee: "Recipient", amount: 1500, currency: "sats" });
    expect(unchanged.needs_human_approval).toBe(false);
    expect(await t.service.pay(unchanged.quote_id)).toMatchObject({ approval: "auto", payout: { chain: "base", asset: "USDC" } });
  });

  it("A05: lookup failures preserve unknown sends and their daily-limit reservation", async () => {
    // Reflect.construct bypasses only TypeScript's private constructor. The
    // real production findPayment implementation receives a failing SDK.
    const adapter = Reflect.construct(BreezWallet, [{ getPayment: async () => { throw new Error("storage temporarily unavailable"); } }, "mainnet"]) as BreezWallet;
    await expect(adapter.findPayment({ idempotencyKey: crypto.randomUUID(), since: now() })).rejects.toThrow(/could not confirm/);
    const t = setup();
    await t.service.addPayee("Recipient", SPARK);
    await t.service.setLimits({ require_confirm_above: 1000, daily: 1003, per_tx: 1000, currency: "sats" });
    const send = t.wallet.send.bind(t.wallet);
    t.wallet.send = async (prepared, id) => { await send(prepared, id); throw new Error("lost send acknowledgement"); };
    t.wallet.findPayment = (ref: PaymentRef) => adapter.findPayment(ref);
    const q = await t.service.quote({ payee: "Recipient", amount: 1000, currency: "sats" });
    expect(await t.service.pay(q.quote_id)).toMatchObject({ status: "sending" });
    await expect(t.service.quote({ payee: "Recipient", amount: 1000, currency: "sats" })).rejects.toThrow(/daily limit/);
    expect(t.wallet.sent).toHaveLength(1);
    expect(t.service.getLimits().spent_last_24h_sats).toBe(1003);
  });

  it("A06: fee increases cannot exceed the daily limit", async () => {
    const t = setup();
    await t.service.setLimits({ daily: 1003, per_tx: 1000, currency: "sats" });
    const q = await t.service.quote({ destination: SPARK, amount: 1000, currency: "sats" });
    t.wallet.feeSats = 8;
    expect(await t.service.pay(q.quote_id)).toMatchObject({ status: "failed", error: expect.stringContaining("daily limit") });
    expect(t.wallet.sent).toHaveLength(0);
    expect(t.service.getLimits()).toMatchObject({ daily_sats: 1003, spent_last_24h_sats: 0 });
  });

  it("A07: tightening limits during preparation stops the send", async () => {
    const t = setup();
    const q = await t.service.quote({ destination: SPARK, amount: 1000, currency: "sats" });
    const prepare = t.wallet.prepareSend.bind(t.wallet);
    let release!: () => void;
    let entered!: () => void;
    const arrived = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { release = r; });
    t.wallet.prepareSend = async (...args) => { entered(); await gate; return prepare(...args); };
    const paying = t.service.pay(q.quote_id);
    await arrived;
    await t.service.setLimits({ per_tx: 0, daily: 0, currency: "sats" });
    release();
    expect(await paying).toMatchObject({ status: "failed", error: expect.stringContaining("blocked by policy") });
    expect(t.service.getLimits().daily_sats).toBe(0);
    expect(t.wallet.sent).toHaveLength(0);
  });
});

/** Exercise the real HTTP handlers without binding a socket. */
async function request(server: OAuthServer, url: string, method = "GET", body = "", headers: Record<string, string> = {}) {
  const req = Object.assign(Readable.from([Buffer.from(body)]), { url, method, headers }) as http.IncomingMessage;
  let status = 200;
  const returnedHeaders: Record<string, string> = {};
  let output = "";
  const res = {
    setHeader(k: string, v: string) { returnedHeaders[k.toLowerCase()] = v; },
    writeHead(s: number, h: Record<string, string> = {}) { status = s; for (const [k, v] of Object.entries(h)) returnedHeaders[k.toLowerCase()] = v; return this; },
    end(v = "") { output += v; return this; },
  } as unknown as http.ServerResponse;
  await server.handle(req, res);
  return { status, headers: returnedHeaders, body: output };
}

describe("security audit: hosted sessions", () => {
  it("caps concurrent wallet openings and reuses an existing user's runtime", async () => {
    const config = loadConfig({ BITDRUM_HOME: temp(), BITDRUM_WALLET: "fake" });
    const hub = new Hub(config, { origin: "https://bitdrum.example", maxActive: 1, idleMs: 60_000 });
    hubs.push(hub);
    const opened = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => hub.runtime(`synthetic_${i}`)));
    expect(opened.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(hub.stats.active_wallets).toBe(1);
    const existing = await hub.runtime("synthetic_0");
    expect(await hub.runtime("synthetic_0")).toBe(existing);
    await hub.runtime("replacement");
    expect(hub.stats.active_wallets).toBe(1);
  });

  it("releases a capacity slot when opening fails", async () => {
    const config = loadConfig({ BITDRUM_HOME: temp(), BITDRUM_WALLET: "fake" });
    const hub = new Hub(config, { origin: "https://bitdrum.example", maxActive: 1, idleMs: 60_000 });
    hubs.push(hub);
    fs.writeFileSync(path.join(config.dataDir, "users", "broken"), "synthetic obstruction");
    await expect(hub.runtime("broken")).rejects.toThrow();
    await hub.runtime("healthy");
    expect(hub.stats.active_wallets).toBe(1);
  });

  it("A08: signing every app out revokes unexchanged codes and in-flight sign-ins", async () => {
    let finish!: (id: string) => { redirect: string };
    const server = new OAuthServer({ origin: "https://bitdrum.example", dataDir: temp(), allow: () => true, allowRegister: () => true,
      hub: { signin: async (f: typeof finish) => { finish = f; return "https://bitdrum.example/?t=synthetic"; } } as unknown as Hub });
    oauths.push(server);
    const uri = "https://client.example/callback";
    const registered = await request(server, "/register", "POST", JSON.stringify({ redirect_uris: [uri] }), { "content-type": "application/json" });
    const clientId = (JSON.parse(registered.body) as { client_id: string }).client_id;
    const verifier = crypto.randomBytes(32).toString("base64url");
    const params = new URLSearchParams({ client_id: clientId, redirect_uri: uri, response_type: "code", code_challenge_method: "S256", code_challenge: digest(verifier).toString("base64url") });
    const consent = await request(server, `/authorize?${params}`);
    const csrf = /bd_csrf=([\w-]+)/.exec(consent.headers["set-cookie"]!)![1]!;
    params.set("csrf", csrf);
    params.set("choice", "signin");
    expect((await request(server, "/authorize", "POST", params.toString(), { cookie: `bd_csrf=${csrf}`, origin: "https://bitdrum.example", "sec-fetch-site": "same-origin" })).status).toBe(303);
    const code = new URL(finish("victim").redirect).searchParams.get("code")!;
    server.revokeUser("victim");
    const exchanged = await request(server, "/token", "POST", new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, redirect_uri: uri, code, code_verifier: verifier }).toString());
    expect(exchanged.status).toBe(400);
    expect(JSON.parse(exchanged.body).error).toBe("invalid_grant");
    expect(() => finish("victim")).toThrow(/sign-in was cancelled/);
    // A deliberate new authorization after revocation still works.
    await request(server, "/authorize", "POST", params.toString(), { cookie: `bd_csrf=${csrf}`, origin: "https://bitdrum.example", "sec-fetch-site": "same-origin" });
    const newCode = new URL(finish("victim").redirect).searchParams.get("code")!;
    const fresh = await request(server, "/token", "POST", new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, redirect_uri: uri, code: newCode, code_verifier: verifier }).toString());
    expect(fresh.status).toBe(200);
  });

  it("A09: sign-in result stays pinned to the page that authenticated", async () => {
    const home = temp();
    const config = loadConfig({ BITDRUM_HOME: home });
    const hub = new Hub(config, { origin: "https://bitdrum.example", maxActive: 20, idleMs: 60_000 });
    hubs.push(hub);
    const id = "u_synthetic";
    const dir = path.join(config.dataDir, "users", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "passkey.json"), JSON.stringify({ credentialId: credential.toString("base64url"), approvalKeyHash: digest(prf).toString("hex"), publicKeys: [spki], publicKeyAlg: -7 }));
    hub.registry.create(id, credential.toString("base64url"));
    const calls: Array<{ method: string; options: unknown; copy?: string }> = [];
    vi.spyOn(PasskeyBridge.prototype, "call").mockImplementation(async function(this: PasskeyBridge, method, args, prompt, options) {
      calls.push({ method, options, copy: prompt.copy });
      if (method === "approve") {
        const a = assertion(this, Buffer.from((args[0] as { $b64: string }).$b64, "base64"));
        return Object.fromEntries(Object.entries(a).map(([k, v]) => [k, { $b64: Buffer.from(v).toString("base64") }]));
      }
      return null;
    });
    await hub.signin((user) => ({ show: connectorPrompt("Welcome", `https://bitdrum.example/mcp/${hub.registry.rotateToken(user)}`) }));
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[0]).toMatchObject({ method: "approve", options: { group: expect.any(String) } });
    expect(calls[1]).toMatchObject({ method: "show", options: calls[0]!.options });
    expect(calls[1]!.copy).toMatch(/\/mcp\/[\w-]+$/);
  });
});
