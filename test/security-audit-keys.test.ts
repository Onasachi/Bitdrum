import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { PasskeyKeys, checkApproval } from "../src/passkey/index.js";
import type { PasskeyBridge } from "../src/passkey/bridge.js";
import type { Assertion } from "../src/passkey/webauthn.js";
import { PasskeyBridge as Bridge } from "../src/passkey/bridge.js";
import { Hub } from "../src/hosted.js";
import { loadConfig } from "../src/config.js";

// Security regressions using synthetic secrets and no wallet network.
const salt = "lightpay/payment-approval/v1";
const prf = (secret: string, input: string) => crypto.createHash("sha256").update(`${secret}:${input}`).digest();
const sha256 = (value: Uint8Array) => crypto.createHash("sha256").update(value).digest();
const b64 = (value: Uint8Array) => ({ $b64: Buffer.from(value).toString("base64") });
const encode = (value: unknown): unknown => value instanceof Uint8Array ? b64(value) : Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, v instanceof Uint8Array ? b64(v) : v]));
const credential = new Uint8Array([1, 2, 3]);
const signingKeys = new Map<string, { publicKey: crypto.KeyObject; privateKey: crypto.KeyObject }>();
function keyOf(secret: string): { publicKey: crypto.KeyObject; privateKey: crypto.KeyObject } {
  let key = signingKeys.get(secret);
  if (!key) {
    key = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    signingKeys.set(secret, key);
  }
  return key;
}
const publicKeyOf = (secret: string) => keyOf(secret).publicKey.export({ format: "der", type: "spki" }).toString("base64");

function fakeAssertion(secret: string, challenge: Uint8Array, origin: string, rpId: string): Assertion {
  const authenticatorData = Buffer.concat([sha256(Buffer.from(rpId)), Buffer.from([0x05, 0, 0, 0, 0])]);
  const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: Buffer.from(challenge).toString("base64url"), origin }));
  const signed = Buffer.concat([authenticatorData, sha256(clientDataJSON)]);
  return { prf: prf(secret, salt), credentialId: credential, authenticatorData, clientDataJSON, signature: crypto.sign("sha256", signed, keyOf(secret).privateKey) };
}

function mockAuthenticator(bridge: PasskeyBridge, secret: () => string) {
  return vi.spyOn(bridge, "call").mockImplementation(async (method, args) => {
    if (method === "approve") {
      const challenge = new Uint8Array(Buffer.from((args[0] as { $b64: string }).$b64, "base64"));
      return encode(fakeAssertion(secret(), challenge, bridge.origin, bridge.rpId));
    }
    const salts = (method === "createPasskey" ? args[1] : args[0]) as string[];
    const seeds = salts.map((s) => b64(prf(secret(), s)));
    return method === "createPasskey"
      ? { credential: { credentialId: b64(credential) }, seeds, publicKey: { $b64: publicKeyOf(secret()) }, publicKeyAlg: -7 }
      : { seeds, credentialId: b64(credential) };
  });
}

it("rejects unsigned answers when the record has no public key", () => {
  const challenge = crypto.randomBytes(32);
  const expected = { challenge, origin: "https://audit.invalid", rpId: "audit.invalid" };
  const answer = fakeAssertion("leaked", challenge, expected.origin, expected.rpId);
  answer.signature = new Uint8Array([0x00]);
  const record = { approvalKeyHash: sha256(answer.prf).toString("hex") };
  expect(() => checkApproval(record, answer, expected)).toThrow(/no verified public key/);
});

it.each(["before", "after"])("rejects replacement approval authority %s unlock", async (when) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-audit-keys-"));
  let wallet = new PasskeyKeys({ dataDir: dir, openBrowser: false, origin: "https://audit.invalid" });
  let secret = "human";
  let mock = mockAuthenticator(wallet.bridge, () => secret);
  try {
    const registeredSeed = await wallet.register();
    if (when === "after") expect(await wallet.unlock()).toEqual(registeredSeed);
    else {
      mock.mockRestore();
      await wallet.close();
      wallet = new PasskeyKeys({ dataDir: dir, openBrowser: false, origin: "https://audit.invalid" });
      mock = mockAuthenticator(wallet.bridge, () => secret);
    }

    const file = path.join(dir, "passkey.json");
    const meta = JSON.parse(fs.readFileSync(file, "utf8"));
    meta.approvalKeyHash = sha256(prf("attacker", salt)).toString("hex");
    // The attacker can choose this signing key, too; it does not need any
    // human credential, PRF output, passphrase, or replacement wallet seed.
    meta.publicKeys = [publicKeyOf("attacker")];
    fs.writeFileSync(file, JSON.stringify(meta));
    if (when === "before") await expect(wallet.unlock()).rejects.toThrow(/didn't come from/);
    secret = "attacker";
    await expect(wallet.approve({ title: "Pay attacker", action: "Approve" })).rejects.toThrow(/didn't come from|locked/);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).walletCheck).toBe(meta.walletCheck);
  } finally {
    mock.mockRestore();
    await wallet.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("migrates a legacy hosted ES256 key by proving its wallet on the pinned sign-in page", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-legacy-signin-"));
  const config = loadConfig({ BITDRUM_HOME: dir });
  const userId = "synthetic-user";
  const userDir = path.join(config.dataDir, "users", userId);
  const wallet = new PasskeyKeys({ dataDir: userDir, openBrowser: false, origin: "https://audit.invalid" });
  const initial = mockAuthenticator(wallet.bridge, () => "human");
  let hub: Hub | undefined;
  try {
    await wallet.register();
    initial.mockRestore();
    await wallet.close();
    const file = path.join(userDir, "passkey.json");
    const { publicKeys: _keys, publicKeyAlg: _alg, ...legacy } = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify(legacy));
    const groups: unknown[] = [];
    const transport = vi.spyOn(Bridge.prototype, "call").mockImplementation(async function(this: PasskeyBridge, method, args, _prompt, options) {
      groups.push(options?.group);
      if (method === "approve") return encode(fakeAssertion("human", Buffer.from((args[0] as { $b64: string }).$b64, "base64"), this.origin, this.rpId));
      if (method === "deriveSeeds") return { seeds: (args[0] as string[]).map((s) => b64(prf("human", s))), credentialId: b64(credential) };
      return null;
    });
    hub = new Hub(config, { origin: "https://audit.invalid", maxActive: 1, idleMs: 60_000 });
    hub.registry.create(userId, Buffer.from(credential).toString("base64url"));
    const finished = vi.fn(() => ({ show: { title: "Connected", action: "" } }));
    await hub.signin(finished);
    await vi.waitFor(() => expect(finished).toHaveBeenCalledWith(userId));
    expect(JSON.parse(fs.readFileSync(file, "utf8")).publicKeys).toContain(publicKeyOf("human"));
    expect(groups).toHaveLength(4);
    expect(new Set(groups).size).toBe(1);
    expect(groups[0]).toEqual(expect.any(String));
    transport.mockRestore();
  } finally {
    vi.restoreAllMocks();
    await wallet.close();
    await hub?.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
