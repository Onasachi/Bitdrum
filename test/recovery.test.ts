import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { PasskeyClient } from "@breeztech/breez-sdk-spark";
import { entropyToMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { Hub, connectorPrompt, type Finish } from "../src/hosted.js";
import { serveHttp } from "../src/http.js";
import { OAuthServer } from "../src/oauth.js";
import { PasskeyBridge, type Prompt } from "../src/passkey/bridge.js";
import { DEFAULT_LABEL, WALLET_SALT, recoveryParams, recoveryRecord } from "../src/passkey/index.js";
import { handleRecovery, recoveryPage, type RecoverySource } from "../src/passkey/recovery.js";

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

function hub(home = temp()) {
  const config = loadConfig({ BITDRUM_HOME: home });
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

/** Waits for the sign-in's last screen, and for the backup step to pass when it's in the way. */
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
  });
});

describe("the recovery page", () => {
  const source: RecoverySource = {
    rpId: "bitdrum.example",
    fallback: { salt: "Bitdrum", bytes: 16 },
    records: (id) => (id === "known-credential-id" ? [{ salt: "LightPay", bytes: 16, walletCheck: "ab".repeat(32) }] : []),
  };
  function get(url: string, method = "GET", src = source) {
    let status = 0;
    let body = "";
    const headers: Record<string, string> = {};
    const res = {
      writeHead(s: number, h: Record<string, string> = {}) { status = s; for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v; return this; },
      end(v = "") { body = v; return this; },
    } as unknown as http.ServerResponse;
    const handled = handleRecovery({ url, method, headers: {} } as http.IncomingMessage, res, src);
    return { handled, status, body, headers };
  }

  it("runs only its own script, can't be framed or cached, and submits nothing", () => {
    const { status, body, headers } = get("/recovery");
    const csp = headers["content-security-policy"]!;
    expect(status).toBe(200);
    expect(csp).toContain(`script-src 'sha256-${recoveryPage(source).hash}'`);
    expect(csp).not.toContain("unsafe-inline' 'wasm");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(headers["cache-control"]).toBe("no-store");
    expect(headers["referrer-policy"]).toBe("no-referrer");
    expect(body).toContain('translate="no"');
    // Its only request is the public record; nothing else on the page can send anything.
    expect(body.match(/fetch\(/g)).toHaveLength(1);
    expect(body).toContain("fetch(`/recovery/record?credential=${base64url(id)}`");
    expect(body).not.toMatch(/sendBeacon|XMLHttpRequest|WebSocket|clipboard|localStorage|sessionStorage|<form/);
  });

  it("carries the whole BIP39 list, in order", () => {
    const { html } = recoveryPage(source);
    const words = JSON.parse(/const WORDLIST = (\[.*?\]);/.exec(html)![1]!) as string[];
    expect(words).toEqual([...wordlist]);
  });

  it("gives out only how a wallet derives and its commitment", () => {
    const known = get("/recovery/record?credential=known-credential-id");
    expect(known.status).toBe(200);
    expect(JSON.parse(known.body)).toEqual({ records: [{ salt: "LightPay", bytes: 16, walletCheck: "ab".repeat(32) }] });
    expect(known.headers["cache-control"]).toBe("no-store");
    expect(JSON.parse(get("/recovery/record?credential=unknown-credential-id").body)).toEqual({ records: [] });
    for (const bad of ["", "x", "../../etc/passwd-aaaaaaaa", "a'b".repeat(9)]) expect(get(`/recovery/record?credential=${encodeURIComponent(bad)}`).status).toBe(400);
    const limited = get("/recovery/record?credential=known-credential-id", "GET", { ...source, allow: () => false });
    expect(limited.status).toBe(429);
    expect(get("/recovery/record?credential=known-credential-id", "POST").handled).toBe(false);
    expect(get("/elsewhere").handled).toBe(false);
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
      expect(await (await fetch(`${base}/recovery/record?credential=unknown-credential-id`)).json()).toEqual({ records: [] });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("reconnecting a passkey the server lost", () => {
  it("rebuilds the same wallet, once, and then signs in normally", async () => {
    const { hub: h, dir } = hub();
    const auth = authenticator("lost-to-a-restore");
    const calls = human(auth);
    const first = await signIn(h);
    await vi.waitFor(() => expect(calls.some((c) => c.method === "backup")).toBe(true), { timeout: 8000 });
    await settled(calls);
    expect(first).toHaveLength(1);
    expect(calls.find((c) => c.method === "deriveSeeds")!.prompt.title).toBe("Reconnect your wallet");
    // Every step of it stays on the page that signed in.
    expect(new Set(calls.map((c) => c.group)).size).toBe(1);

    const words = entropyToMnemonic(auth.prf(DEFAULT_LABEL).subarray(0, 16), wordlist);
    expect(recoveryRecord(dir(first[0]!), auth.credentialId)).toEqual({ salt: DEFAULT_LABEL, bytes: 16, walletCheck: commitment(words) });
    expect(h.recoverySource().records(auth.credentialId)).toEqual([{ salt: DEFAULT_LABEL, bytes: 16, walletCheck: commitment(words) }]);

    calls.length = 0;
    const again = await signIn(h);
    await settled(calls);
    expect(again).toEqual(first);
    expect(calls.map((c) => c.method)).toEqual(["approve", "show"]);
    expect(h.stats.users).toBe(1);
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

  it("isn't blocked by someone who claimed the passkey id first", async () => {
    const { hub: h, dir } = hub();
    const victim = authenticator("real-owner");
    // A passkey id isn't secret: this attacker answers with it, using their own key and PRF.
    const attacker = authenticator("attacker", victim.id);
    let calls = human(attacker);
    const theirs = await signIn(h);
    await vi.waitFor(() => expect(calls.some((c) => c.method === "backup")).toBe(true), { timeout: 8000 });
    await settled(calls);
    expect(theirs).toHaveLength(1);

    vi.restoreAllMocks();
    calls = human(victim);
    const mine = await signIn(h);
    await vi.waitFor(() => expect(calls.some((c) => c.method === "backup")).toBe(true), { timeout: 8000 });
    await settled(calls);
    expect(mine).toHaveLength(1);
    expect(mine[0]).not.toBe(theirs[0]);
    const words = entropyToMnemonic(victim.prf(DEFAULT_LABEL).subarray(0, 16), wordlist);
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
    expect(h.recoverySource().records(owner.credentialId)).toEqual([{ salt: "LightPay", bytes: 16, walletCheck: "cd".repeat(32) }]);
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
