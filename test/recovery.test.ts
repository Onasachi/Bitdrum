import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { PasskeyClient } from "@breeztech/breez-sdk-spark";
import { entropyToMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { Hub, connectorPrompt, type Finish } from "../src/hosted.js";
import { serveHttp } from "../src/http.js";
import { OAuthServer } from "../src/oauth.js";
import { PasskeyBridge, type Prompt } from "../src/passkey/bridge.js";
import { createRuntime } from "../src/runtime.js";
import { createServer } from "../src/server.js";
import { BreezWallet } from "../src/wallet/breez.js";
import { DEFAULT_LABEL, WALLET_SALT, olderRecoveryParams, recoveryParams, recoveryRecord } from "../src/passkey/index.js";
import { RecoveryPage, recoveryPage, type RecoverySource } from "../src/passkey/recovery.js";

const ORIGIN = "https://bitdrum.example";
const sha256 = (v: Uint8Array | string) => crypto.createHash("sha256").update(v).digest();
const b64 = (v: Uint8Array) => ({ $b64: Buffer.from(v).toString("base64") });
const unb64 = (v: unknown) => Buffer.from((v as { $b64: string }).$b64, "base64");

const homes: string[] = [];
const hubs: Hub[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const hub of hubs.splice(0)) await hub.shutdown();
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

function temp() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-recovery-"));
  homes.push(home);
  return home;
}

/** A stand-in passkey: a real P-256 key, and a PRF that is a keyed hash of the salt. */
function authenticator(secret: string, id = sha256(`credential/${secret}`)) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const prf = (salt: string) => sha256(`${secret}/${salt}`);
  return {
    id,
    credentialId: id.toString("base64url"),
    spki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    prf,
    assertion(bridge: PasskeyBridge, challenge: Buffer, salt: string) {
      const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: challenge.toString("base64url"), origin: bridge.origin }));
      const authenticatorData = Buffer.concat([sha256(bridge.rpId), Buffer.from([0x01 | 0x04 | 0x08 | 0x10]), Buffer.alloc(4)]);
      const signature = crypto.sign("sha256", Buffer.concat([authenticatorData, sha256(clientDataJSON)]), privateKey);
      return { prf: b64(prf(salt)), credentialId: b64(id), authenticatorData: b64(authenticatorData), clientDataJSON: b64(clientDataJSON), signature: b64(signature) };
    },
  };
}
type Auth = ReturnType<typeof authenticator>;

/** Answers each bridge job as the human at this passkey would. */
function human(auth: Auth, opts: { decline?: boolean } = {}) {
  const calls: Array<{ method: string; prompt: Prompt; group?: string }> = [];
  vi.spyOn(PasskeyBridge.prototype, "call").mockImplementation(async function (this: PasskeyBridge, method, args, prompt, options) {
    calls.push({ method, prompt, group: options?.group });
    if (method === "approve") return auth.assertion(this, unb64(args[0]), args[2] as string);
    if (method === "deriveSeeds") {
      if (opts.decline) throw Object.assign(new Error("Declined by the user"), { name: "PasskeyUserCancelledError" });
      return { seeds: (args[0] as string[]).map((s) => b64(auth.prf(s))), credentialId: b64(auth.id) };
    }
    return null;
  });
  return calls;
}

function hub() {
  const config = loadConfig({ BITDRUM_HOME: temp() });
  const h = new Hub(config, { origin: ORIGIN, maxActive: 5, idleMs: 60_000 });
  hubs.push(h);
  return { hub: h, config, dir: (id: string) => path.join(config.dataDir, "users", id) };
}

async function signIn(h: Hub) {
  const finished: string[] = [];
  await h.signin((id): Finish => {
    finished.push(id);
    return { show: connectorPrompt("Welcome", `${ORIGIN}/mcp/token`) };
  });
  return finished;
}

/** Waits for the sign-in's last screen. */
const settled = (calls: Array<{ method: string }>) => vi.waitFor(() => expect(calls.at(-1)?.method).toBe("show"), { timeout: 8000 });

const commitment = (words: string) => sha256(`bitdrum/wallet-check/v1\nmnemonic\n${words}\n`).toString("hex");

describe("the words a passkey wallet is", () => {
  it("are what Breez derives: the first 16 bytes of the PRF of the wallet's label", async () => {
    // The recovery page reimplements this in the browser. If an SDK update changes it, this must fail.
    const auth = authenticator("sdk-contract");
    const credential = { credentialId: auth.id, userId: new Uint8Array(16).fill(1), aaguid: null, backupEligible: null };
    const provider = {
      deriveSeeds: async (salts: string[]) => ({ seeds: salts.map((s) => new Uint8Array(auth.prf(s))), credentialId: auth.id }),
      createPasskey: async (_e: Uint8Array[], salts: string[]) => ({ credential, seeds: salts.map((s) => new Uint8Array(auth.prf(s))) }),
      isSupported: async () => true,
    };
    const client = new PasskeyClient(provider as never, null, { defaultLabel: DEFAULT_LABEL });
    const { wallet } = await client.signIn({ label: DEFAULT_LABEL, allowCredentials: [auth.id] });
    const { salt, bytes } = recoveryParams("breez");
    expect(salt).toBe(DEFAULT_LABEL);
    expect((wallet.seed as { mnemonic: string }).mnemonic).toBe(entropyToMnemonic(auth.prf(salt).subarray(0, bytes), wordlist));
  });

  it("follow the record: an older label, or Bitdrum's own derivation", () => {
    expect(recoveryParams("breez", "LightPay")).toEqual({ salt: "LightPay", bytes: 16 });
    expect(recoveryParams("native", "LightPay")).toEqual({ salt: WALLET_SALT, bytes: 32 });
    expect(olderRecoveryParams("breez")).toEqual([{ salt: "LightPay", bytes: 16 }]);
    expect(olderRecoveryParams("breez", "LightPay")).toEqual([]);
    expect(olderRecoveryParams("native")).toEqual([]);
  });
});

describe("the recovery page", () => {
  const owner = authenticator("page-owner");
  const site = { origin: ORIGIN, rpId: "bitdrum.example" } as PasskeyBridge;
  const stored = { salt: "LightPay", bytes: 16 as const, walletCheck: "ab".repeat(32), createdAt: "2026-10-29T13:40:00.000Z", publicKeys: [owner.spki], publicKeyAlg: -7 };
  const source = (over: Partial<RecoverySource> = {}): RecoverySource => ({
    rpId: "bitdrum.example",
    origin: () => ORIGIN,
    fallback: { salt: "Bitdrum", bytes: 16 },
    older: [{ salt: "LightPay", bytes: 16 }],
    records: (id) => (id === owner.credentialId ? [stored] : []),
    ...over,
  });
  async function call(page: RecoveryPage, url: string, method = "GET", body?: unknown) {
    let status = 0;
    let out = "";
    const headers: Record<string, string> = {};
    const res = {
      writeHead(s: number, h: Record<string, string> = {}) { status = s; for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v; return this; },
      end(v = "") { out = v; return this; },
    } as unknown as http.ServerResponse;
    const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
    const req = Object.assign((async function* () { if (text) yield Buffer.from(text); })(), { url, method, headers: {} }) as unknown as http.IncomingMessage;
    const handled = await page.handle(req, res);
    return { handled, status, body: out, headers };
  }
  const challenge = async (page: RecoveryPage) => (JSON.parse((await call(page, "/recovery/challenge", "POST")).body) as { challenge: string }).challenge;
  /** A signed answer to `c`, as the page sends it: no PRF output in it. */
  function proof(by: Auth, c: string) {
    const a = by.assertion(site, Buffer.from(c, "base64url"), "unused");
    const url = (v: { $b64: string }) => Buffer.from(v.$b64, "base64").toString("base64url");
    return { challenge: c, credentialId: url(a.credentialId), authenticatorData: url(a.authenticatorData), clientDataJSON: url(a.clientDataJSON), signature: url(a.signature) };
  }

  it("runs only its own script, can't be framed or cached, and submits nothing", async () => {
    const { status, body, headers } = await call(new RecoveryPage(source()), "/recovery");
    const csp = headers["content-security-policy"]!;
    expect(status).toBe(200);
    expect(csp).toContain(`script-src 'sha256-${recoveryPage(source()).hash}'`);
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(headers["cache-control"]).toBe("no-store");
    expect(headers["referrer-policy"]).toBe("no-referrer");
    expect(body).toContain('translate="no"');
    // Two requests in the whole page: a challenge, and the passkey's signature. No PRF output goes in either.
    expect(body.match(/fetch\(/g)).toHaveLength(2);
    expect(body).toContain("body: JSON.stringify({ challenge, ...proof })");
    expect(body).not.toMatch(/sendBeacon|XMLHttpRequest|WebSocket|clipboard|localStorage|<form/);
    // One note for the Bitdrum page that sent the human here, and only this: the passkey's id and whether the copy was checked.
    expect(body).toContain("const note = { credentialId: shownFor, checked };");
    expect(body.match(/sessionStorage/g)).toEqual(["sessionStorage"]);
    expect(body).toContain('sessionStorage.setItem("bd_recovery_saved", JSON.stringify(note))');
    expect(body.match(/postMessage\(/g)).toHaveLength(1);
    expect(body).toContain("channel.postMessage(note)");
    expect(body.match(/shownFor = /g)).toHaveLength(2);
    expect(body).toContain("shownFor = first.proof.credentialId;");
    expect(body.match(/announce\(/g)).toHaveLength(2);
    expect(body).toContain("announce(checked);");
  });

  it("carries the whole BIP39 list, in order", () => {
    const { html } = recoveryPage(source());
    const words = JSON.parse(/const WORDLIST = (\[.*?\]);/.exec(html)![1]!) as string[];
    expect(words).toEqual([...wordlist]);
  });

  it("gives a wallet's commitment only to a fresh signature from its passkey", async () => {
    const page = new RecoveryPage(source());
    const c = await challenge(page);
    const answer = await call(page, "/recovery/record", "POST", proof(owner, c));
    expect(answer.status).toBe(200);
    expect(answer.headers["cache-control"]).toBe("no-store");
    expect(JSON.parse(answer.body)).toEqual({ records: [{ salt: "LightPay", bytes: 16, walletCheck: "ab".repeat(32), createdAt: stored.createdAt }] });

    // Replaying it, or skipping the challenge, gets nothing.
    expect((await call(page, "/recovery/record", "POST", proof(owner, c))).status).toBe(409);
    expect((await call(page, "/recovery/record", "POST", proof(owner, crypto.randomBytes(32).toString("base64url")))).status).toBe(409);

    // Knowing the passkey id isn't enough: an attacker can sign with their own key under it.
    const impostor = authenticator("impostor", owner.id);
    const forged = await call(page, "/recovery/record", "POST", proof(impostor, await challenge(page)));
    expect(forged.status).toBe(200);
    expect(JSON.parse(forged.body)).toEqual({ records: [] });
    expect(forged.body).not.toContain("abab");
  });

  it("refuses a challenge past its time, another site's answer, and junk", async () => {
    const page = new RecoveryPage(source());
    const old = await challenge(page);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);
    expect((await call(page, "/recovery/record", "POST", proof(owner, old))).status).toBe(409);
    clock.mockRestore();
    const c = await challenge(page);
    const elsewhere = owner.assertion({ origin: "https://evil.example", rpId: "bitdrum.example" } as PasskeyBridge, Buffer.from(c, "base64url"), "x");
    const url = (v: { $b64: string }) => Buffer.from(v.$b64, "base64").toString("base64url");
    const offSite = await call(page, "/recovery/record", "POST", { challenge: c, credentialId: url(elsewhere.credentialId), authenticatorData: url(elsewhere.authenticatorData), clientDataJSON: url(elsewhere.clientDataJSON), signature: url(elsewhere.signature) });
    expect(offSite.status).toBe(403);
    expect((await call(page, "/recovery/record", "POST", "not json")).status).toBe(400);
    expect((await call(page, "/recovery/record", "POST", { ...proof(owner, await challenge(page)), credentialId: "../../etc/passwd-aaaaaaaa" })).status).toBe(400);
    expect((await call(page, "/recovery/record", "POST", "x".repeat(20_000))).status).toBe(400);
    expect((await call(page, "/recovery/record")).handled).toBe(false);
    expect((await call(page, "/elsewhere")).handled).toBe(false);
  });

  it("can't be locked for everyone by asking for challenges", async () => {
    const page = new RecoveryPage(source());
    const internal = page as unknown as { spent: Map<string, number>; issue(): string; take(c: string): boolean };
    for (let i = 0; i < 50_000; i++) internal.issue();
    // Issuing stores nothing, and a real user still gets through afterward.
    expect(internal.spent.size).toBe(0);
    expect(JSON.parse((await call(page, "/recovery/record", "POST", proof(owner, await challenge(page)))).body).records).toHaveLength(1);

    // Spent ones are remembered, within a fixed size.
    for (let i = 0; i < 20_100; i++) expect(internal.take(internal.issue())).toBe(true);
    expect(internal.spent.size).toBeLessThanOrEqual(20_000);
  });

  it("only accepts challenges it issued, unaltered", async () => {
    const page = new RecoveryPage(source());
    const internal = page as unknown as { take(c: string): boolean };
    const real = await challenge(page);
    const raw = Buffer.from(real, "base64url");
    raw[0]! ^= 1; // a later expiry, say
    expect(internal.take(raw.toString("base64url"))).toBe(false);
    expect(internal.take(await challenge(new RecoveryPage(source())))).toBe(false); // another server's
    expect(internal.take(`${real}=`)).toBe(false);
    expect(internal.take(real)).toBe(true);
    expect(internal.take(real)).toBe(false);
  });

  it("asks an older record to unlock once rather than handing out its commitment", async () => {
    const page = new RecoveryPage(source({ records: () => [{ ...stored, publicKeys: undefined }] }));
    const answer = await call(page, "/recovery/record", "POST", proof(owner, await challenge(page)));
    expect(JSON.parse(answer.body)).toEqual({ records: [{ salt: "LightPay", bytes: 16, walletCheck: null }] });
  });

  it("is served by the hosted server without any session token", async () => {
    const home = temp();
    const { server, hub: h } = await serveHttp(loadConfig({ BITDRUM_HOME: home, BITDRUM_WALLET: "fake" }), { port: 0, origin: ORIGIN, maxActive: 5, idleMs: 60_000 });
    hubs.push(h);
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const page = await fetch(`${base}/recovery`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("Save your recovery phrase");
      expect((await (await fetch(`${base}/recovery/challenge`, { method: "POST" })).json() as { challenge: string }).challenge).toMatch(/^[\w-]{64}$/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("reconnecting a passkey the server lost", () => {
  const wordsOf = (auth: Auth, label: string) => entropyToMnemonic(auth.prf(label).subarray(0, 16), wordlist);

  it("rebuilds the same wallet, once, offers a backup, and then signs in normally", async () => {
    const { hub: h, dir } = hub();
    const auth = authenticator("lost-to-a-restore");
    const calls = human(auth);
    const first = await signIn(h);
    await settled(calls);
    expect(first).toHaveLength(1);
    expect(calls.find((c) => c.method === "deriveSeeds")!.prompt.title).toBe("Reconnect your wallet");
    // The backup rides on the last screen: no job stays open on the server while the human writes.
    expect(calls.at(-1)!.prompt.backup).toMatchObject({ credentialId: auth.credentialId, action: "Continue" });
    expect(JSON.stringify(calls.at(-1)!.prompt)).not.toContain(wordsOf(auth, DEFAULT_LABEL));
    // Every step of it stays on the page that signed in.
    expect(new Set(calls.map((c) => c.group)).size).toBe(1);

    const check = commitment(wordsOf(auth, DEFAULT_LABEL));
    expect(recoveryRecord(dir(first[0]!), auth.credentialId)).toMatchObject({ salt: DEFAULT_LABEL, bytes: 16, walletCheck: check });
    expect(h.recoverySource().records(auth.credentialId).map((r) => r.walletCheck)).toEqual([check]);

    calls.length = 0;
    const again = await signIn(h);
    await settled(calls);
    expect(again).toEqual(first);
    expect(calls.map((c) => c.method)).toEqual(["approve", "show"]);
    expect(calls.at(-1)!.prompt.backup).toBeUndefined();
    expect(h.stats.users).toBe(1);
  });

  it("marks a rebuilt wallet, so the recovery page can't certify a guess", async () => {
    // This passkey's wallet is under the older label, and that record is gone. Nothing on the server can know.
    const auth = authenticator("from-the-first-hour");
    const { hub: h, dir } = hub();
    const calls = human(auth);
    const finished = await signIn(h);
    await settled(calls);
    const record = recoveryRecord(dir(finished[0]!), auth.credentialId)!;
    expect(record).toMatchObject({ salt: DEFAULT_LABEL, rebuilt: true });
    expect(record.walletCheck).not.toBe(commitment(wordsOf(auth, "LightPay")));
    // The older wallet's words stay reachable, and the step says so.
    expect(h.recoverySource().older).toEqual([{ salt: "LightPay", bytes: 16 }]);
    expect(calls.at(-1)!.prompt.backup!.detail.join(" ")).toMatch(/still empty after a minute/);
  });

  it("opens no wallet to reconnect, whatever a made-up answer claims", async () => {
    const { hub: h } = hub();
    const calls = human(authenticator("anonymous"));
    await signIn(h);
    await settled(calls);
    expect(h.stats.active_wallets).toBe(0);
  });

  it("creates nothing if the human declines", async () => {
    const { hub: h, config } = hub();
    const calls = human(authenticator("declines"), { decline: true });
    const finished = await signIn(h);
    await settled(calls);
    expect(calls.at(-1)!.prompt.title).toBe("Wallet not reconnected");
    expect(finished).toHaveLength(0);
    expect(h.stats.users).toBe(0);
    expect(fs.readdirSync(path.join(config.dataDir, "users"))).toEqual([]);
  });

  it("refuses a made-up passkey id too long to be real, and stores nothing", async () => {
    const { hub: h, config } = hub();
    const calls = human(authenticator("oversized", crypto.randomBytes(700_000)));
    const finished = await signIn(h);
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 30));
    expect(finished).toHaveLength(0);
    expect(calls.map((c) => c.method)).toEqual(["approve"]);
    expect(h.stats.users).toBe(0);
    expect(fs.readdirSync(path.join(config.dataDir, "users"))).toEqual([]);
  });

  it("explains itself to a passkey type it can't reconnect", async () => {
    const { hub: h, config } = hub();
    const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const auth = authenticator("rsa-passkey");
    const base = auth.assertion.bind(auth);
    auth.assertion = (bridge, challenge, salt) => {
      const a = base(bridge, challenge, salt);
      const signed = Buffer.concat([unb64(a.authenticatorData), sha256(unb64(a.clientDataJSON))]);
      return { ...a, signature: b64(crypto.sign("sha256", signed, rsa.privateKey)) };
    };
    const calls = human(auth);
    await signIn(h);
    await settled(calls);
    expect(calls.at(-1)!.prompt.title).toBe("Wallet not reconnected");
    expect(calls.at(-1)!.prompt.detail!.join(" ")).toMatch(/can't be reconnected.*recovery phrase/);
    expect(fs.readdirSync(path.join(config.dataDir, "users"))).toEqual([]);
  });

  it("isn't blocked by someone who claimed the passkey id first", async () => {
    const { hub: h, dir } = hub();
    const victim = authenticator("real-owner");
    // A passkey id isn't secret: this attacker answers with it, using their own key and PRF.
    const attacker = authenticator("attacker", victim.id);
    let calls = human(attacker);
    const theirs = await signIn(h);
    await settled(calls);
    expect(theirs).toHaveLength(1);

    vi.restoreAllMocks();
    calls = human(victim);
    const mine = await signIn(h);
    await settled(calls);
    expect(mine).toHaveLength(1);
    expect(mine[0]).not.toBe(theirs[0]);
    const words = wordsOf(victim, DEFAULT_LABEL);
    expect(recoveryRecord(dir(mine[0]!), victim.credentialId)!.walletCheck).toBe(commitment(words));
    // The attacker's claim opens only the attacker's own wallet, and each signs back in to their own.
    expect(recoveryRecord(dir(theirs[0]!), victim.credentialId)!.walletCheck).not.toBe(commitment(words));
    vi.restoreAllMocks();
    calls = human(victim);
    expect(await signIn(h).then(async (f) => { await settled(calls); return f; })).toEqual(mine);
  });

  it("never rebuilds over an account whose proof failed", async () => {
    const { hub: h, dir } = hub();
    const owner = authenticator("account-owner");
    // Knows the approval key (say, it leaked) but can't produce the passkey's signature.
    const thief = { ...authenticator("thief", owner.id), prf: owner.prf };
    const stolen = authenticator("thief", owner.id);
    thief.assertion = (bridge, challenge, salt) => ({ ...stolen.assertion(bridge, challenge, salt), prf: b64(owner.prf(salt)) });
    const id = "u_existing";
    fs.mkdirSync(dir(id), { recursive: true });
    fs.writeFileSync(path.join(dir(id), "passkey.json"), JSON.stringify({ credentialId: owner.credentialId, approvalKeyHash: sha256(owner.prf("lightpay/payment-approval/v1")).toString("hex"), publicKeys: [owner.spki], publicKeyAlg: -7 }));
    h.registry.create(id, owner.credentialId);
    const calls = human(thief as Auth);
    const finished = await signIn(h);
    await settled(calls);
    expect(finished).toHaveLength(0);
    expect(calls.at(-1)!.prompt.title).toBe("No Bitdrum wallet for that passkey");
    expect(calls.some((c) => c.method === "deriveSeeds")).toBe(false);
    expect(h.stats.users).toBe(1);
  });

  it("doesn't open a second record for the server's owner wallet", async () => {
    const { hub: h, config } = hub();
    const owner = authenticator("server-owner");
    fs.writeFileSync(path.join(config.dataDir, "passkey.json"), JSON.stringify({ credentialId: owner.credentialId, label: "LightPay", approvalKeyHash: sha256(owner.prf("lightpay/payment-approval/v1")).toString("hex"), walletCheck: "cd".repeat(32) }));
    const calls = human(owner);
    const finished = await signIn(h);
    await settled(calls);
    expect(finished).toHaveLength(0);
    expect(calls.at(-1)!.prompt.title).toBe("That's the owner wallet");
    expect(h.stats.users).toBe(0);
    // Its recovery words still come from its own record, with its older label.
    expect(h.recoverySource().records(owner.credentialId)).toMatchObject([{ salt: "LightPay", bytes: 16, walletCheck: "cd".repeat(32) }]);
  });
});

describe("claims filed on one passkey id", () => {
  it("can't add work to a sign-in or crowd the real account out", async () => {
    const { hub: h, dir } = hub();
    const owner = authenticator("real-account");
    const id = "u_real";
    fs.mkdirSync(dir(id), { recursive: true });
    fs.writeFileSync(path.join(dir(id), "passkey.json"), JSON.stringify({ credentialId: owner.credentialId, approvalKeyHash: sha256(owner.prf("lightpay/payment-approval/v1")).toString("hex"), publicKeys: [owner.spki], publicKeyAlg: -7, walletCheck: "ef".repeat(32) }));
    h.registry.create(id, owner.credentialId);
    for (let i = 0; i < 40; i++) h.registry.create(`u_claim${i}`, `${owner.credentialId}.${i.toString().padStart(32, "0")}`);

    const reads = vi.spyOn(fs, "readFileSync");
    const lookups = h.recoverySource().records(owner.credentialId);
    expect(lookups.map((r) => r.walletCheck)).toEqual(["ef".repeat(32)]);
    expect(reads.mock.calls.filter(([f]) => String(f).endsWith("passkey.json")).length).toBeLessThanOrEqual(9);
    reads.mockClear();

    const calls = human(owner);
    const finished = await signIn(h);
    await settled(calls);
    expect(finished).toEqual([id]);
    // Its own record, read to verify and to name the passkey. None of the forty.
    expect(reads.mock.calls.filter(([f]) => String(f).endsWith("passkey.json")).every(([f]) => String(f).includes(id))).toBe(true);
  });
});

describe("the link the agent is given", () => {
  it("names this wallet's passkey, so the page can't confirm another one on the device, and carries no words", async () => {
    const rt = await createRuntime(loadConfig({ BITDRUM_HOME: temp(), BITDRUM_WALLET: "fake", BITDRUM_DESKTOP_NOTIFY: "0" }));
    rt.passkeys = { bridge: { origin: ORIGIN, url: `${ORIGIN}/?t=x` }, registered: true, credentialId: "this-wallets-passkey-id" } as unknown as typeof rt.passkeys;
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([createServer(rt).connect(a), client.connect(b)]);
    const read = async (name: string) => JSON.parse((await client.callTool({ name, arguments: {} }) as { content: Array<{ text: string }> }).content[0]!.text);
    const link = `${ORIGIN}/recovery#c=this-wallets-passkey-id`;
    expect((await read("wallet_status")).recovery_phrase_page).toBe(link);
    expect((await read("get_started")).backup.page).toBe(link);
    await client.close();
    rt.passkeys = undefined;
    await rt.close();
  });
});

describe("a wallet opened on empty storage", () => {
  const info = (balanceSats: number) => ({ balanceSats, tokenBalances: new Map() });
  const wallet = (sdk: object, empty: boolean) => new (BreezWallet as unknown as new (s: object, n: string, e: boolean) => BreezWallet)(sdk, "regtest", empty);

  it("says its balance may be too low until its first sync, without making anyone wait", async () => {
    const getInfo = vi.fn(async () => info(0));
    const w = wallet({ getInfo }, true);
    expect(await w.getBalance()).toMatchObject({ sats: 0, syncing: true });
    expect(getInfo).toHaveBeenLastCalledWith({ ensureSynced: false });
    (w as unknown as { handleEvent(e: { type: string }): void }).handleEvent({ type: "synced" });
    expect(await w.getBalance()).not.toHaveProperty("syncing");
  });

  it("changes nothing for a wallet with storage", async () => {
    const getInfo = vi.fn(async () => info(7));
    expect(await wallet({ getInfo }, false).getBalance()).toEqual({ sats: 7, stableUsd: 0, stableBalanceActive: false, stableBalanceSupported: false });
    expect(getInfo).toHaveBeenCalledWith({ ensureSynced: false });
  });
});

describe("a returning browser", () => {
  async function consent(cookie?: string) {
    const home = temp();
    const oauth = new OAuthServer({ origin: ORIGIN, dataDir: home, hub: {} as Hub, allow: () => true, allowRegister: () => true });
    const body = JSON.stringify({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], client_name: "Claude" });
    const request = (url: string, method: string, text = "", headers: Record<string, string> = {}) => {
      let out = "";
      const res = {
        setHeader() {}, writeHead() { return this; }, end(v = "") { out += v; return this; },
      } as unknown as http.ServerResponse;
      const req = Object.assign((async function* () { if (text) yield Buffer.from(text); })(), { url, method, headers }) as unknown as http.IncomingMessage;
      return oauth.handle(req, res).then(() => out);
    };
    const { client_id } = JSON.parse(await request("/register", "POST", body, { "content-type": "application/json" })) as { client_id: string };
    const params = new URLSearchParams({ client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", response_type: "code", code_challenge_method: "S256", code_challenge: "a".repeat(43) });
    const html = await request(`/authorize?${params}`, "GET", "", cookie ? { cookie } : {});
    oauth.close();
    return html;
  }

  it("leads with signing in, and a new visitor with creating a wallet", async () => {
    const fresh = await consent();
    expect(fresh.indexOf('value="signup"')).toBeLessThan(fresh.indexOf('value="signin"'));
    expect(fresh).toContain("Create my wallet");
    const back = await consent("bd_csrf=abc; bd_wallet=1");
    expect(back.indexOf('value="signin"')).toBeLessThan(back.indexOf('value="signup"'));
    expect(back).toContain("Sign in to my wallet");
    expect(back).toContain("Create a separate new wallet");
    expect(back).toContain("new, empty address");
    expect(await consent("bd_wallet=10")).toContain("Create my wallet");
  });
});
