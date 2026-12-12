import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { PasskeyKeys, WALLET_SALT, checkApproval, identifyPasskey, passkeyMnemonic } from "../src/passkey/index.js";
import { validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { PasskeyBridge } from "../src/passkey/bridge.js";
import { createRuntime } from "../src/runtime.js";
import { senderChallenge, type NairaSender } from "../src/naira-sender.js";
import { PassphraseKeys } from "../src/wallet/passphrase.js";
import { createSeed } from "../src/wallet/seed.js";

const APPROVAL_SALT = "lightpay/payment-approval/v1";
const CREDENTIAL = new Uint8Array([7, 7, 7]);

interface Job {
  id: string;
  claim: string;
  method: string;
  args: unknown[];
}

const b64 = (bytes: Uint8Array) => ({ $b64: Buffer.from(bytes).toString("base64") });
const unb64 = (v: unknown) => new Uint8Array(Buffer.from((v as { $b64: string }).$b64, "base64"));
/** A stand-in authenticator: PRF output = sha256(secret, salt). */
const prf = (secret: string, salt: string) => new Uint8Array(crypto.createHash("sha256").update(`${secret}:${salt}`).digest());
/** Each stand-in authenticator's signing key, ES256 unless asked otherwise. */
const keys = new Map<string, { publicKey: crypto.KeyObject; privateKey: crypto.KeyObject }>();
const keyOf = (secret: string, kind: "ec" | "rsa" = "ec") => {
  const id = `${secret}/${kind}`;
  if (!keys.has(id)) keys.set(id, kind === "ec" ? crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }) : crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }));
  return keys.get(id)!;
};
const spkiOf = (secret: string, kind: "ec" | "rsa" = "ec") => keyOf(secret, kind).publicKey.export({ format: "der", type: "spki" }).toString("base64");

interface Options {
  /** Registration from a browser that doesn't report the public key (or from before Bitdrum asked for it). */
  legacy?: boolean;
  kind?: "ec" | "rsa";
  /** Change the signed assertion before it's sent, e.g. to replay or break it. */
  tamper?: (a: { authenticatorData: Buffer; clientData: Record<string, unknown> }) => void;
}

/** An assertion as a browser returns it: authenticator data, client data, and the signature over both. */
function assertion(bridge: PasskeyBridge, secret: string, challenge: Uint8Array, salt: string, opts: Options = {}, walletSalt?: string) {
  const authenticatorData = Buffer.concat([crypto.createHash("sha256").update(bridge.rpId).digest(), Buffer.from([0x05, 0, 0, 0, 0])]);
  const clientData: Record<string, unknown> = { type: "webauthn.get", challenge: Buffer.from(challenge).toString("base64url"), origin: bridge.origin };
  opts.tamper?.({ authenticatorData, clientData });
  const clientDataJSON = Buffer.from(JSON.stringify(clientData));
  const signed = Buffer.concat([authenticatorData, crypto.createHash("sha256").update(clientDataJSON).digest()]);
  return {
    prf: b64(prf(secret, salt)),
    ...(walletSalt ? { walletPrf: b64(prf(secret, walletSalt)) } : {}),
    credentialId: b64(CREDENTIAL),
    authenticatorData: b64(authenticatorData),
    clientDataJSON: b64(clientDataJSON),
    signature: b64(crypto.sign("sha256", signed, keyOf(secret, opts.kind).privateKey)),
  };
}

/** Talks to the bridge API the way the passkey page does: anyone with the link can. `page` is its per-load id. */
function client(bridge: PasskeyBridge, page = "human") {
  const url = new URL(bridge.url);
  const headers = { "x-bitdrum-token": url.searchParams.get("t")!, "x-bitdrum-page": page };
  return {
    async next(signal?: AbortSignal): Promise<Job> {
      return (await fetch(`${url.origin}/api/next`, { headers, signal })).json() as Promise<Job>;
    },
    async post(body: Record<string, unknown>): Promise<number> {
      const res = await fetch(`${url.origin}/api/result`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return res.status;
    },
  };
}

/** Answers one ceremony as an authenticator holding `secret` would, from page `secret`. */
async function answer(bridge: PasskeyBridge, secret: string, check?: (job: Job) => void, opts: Options = {}): Promise<void> {
  const page = client(bridge, secret);
  const job = await page.next();
  check?.(job);
  let value: unknown;
  if (job.method === "approve") {
    value = assertion(bridge, secret, unb64(job.args[0]), job.args[2] as string, opts, job.args[3] as string | undefined);
  } else if (job.method === "createNative") {
    value = { credentialId: b64(CREDENTIAL), ...(opts.legacy ? {} : { publicKey: { $b64: spkiOf(secret, opts.kind) }, publicKeyAlg: -7 }) };
  } else {
    const salts = (job.method === "createPasskey" ? job.args[1] : job.args[0]) as string[];
    const seeds = salts.map((s) => b64(prf(secret, s)));
    value =
      job.method === "createPasskey"
        ? {
            credential: { credentialId: b64(CREDENTIAL) },
            seeds,
            ...(opts.legacy ? {} : { publicKey: { $b64: spkiOf(secret, opts.kind) }, publicKeyAlg: opts.kind === "rsa" ? -257 : -7 }),
          }
        : { seeds, credentialId: b64(CREDENTIAL) };
  }
  expect(await page.post({ id: job.id, claim: job.claim, ok: true, value })).toBe(200);
}

describe("passkey bridge against a client that holds the link", () => {
  let dir: string;
  let wallet: PasskeyKeys;
  let seed: unknown;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-passkey-"));
    wallet = new PasskeyKeys({ dataDir: dir, openBrowser: false });
    await wallet.bridge.start();
    const registering = wallet.register();
    await answer(wallet.bridge, "human"); // create the passkey (and derive the wallet in the same ceremony)
    await answer(wallet.bridge, "human"); // enroll the approval key
    seed = await registering;
  });

  afterEach(async () => {
    await wallet.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("lets a newer prompt for the same thing replace one still waiting, and tells its page", async () => {
    const page = client(wallet.bridge, "human");
    const url = new URL(wallet.bridge.url);
    const alive = async (job: Job) =>
      ((await (await fetch(`${url.origin}/api/alive`, { method: "POST", headers: { "x-bitdrum-token": url.searchParams.get("t")!, "Content-Type": "application/json" }, body: JSON.stringify({ id: job.id, claim: job.claim }) })).json()) as { alive: boolean }).alive;

    const old = wallet.approve({ title: "Pay 372.75 USDT", action: "Approve", replaces: "payout-to-8813" });
    const shown = await page.next();
    expect(await alive(shown)).toBe(true);

    const newer = wallet.approve({ title: "Pay 2 USDT", action: "Approve", replaces: "payout-to-8813" });
    await expect(old).rejects.toThrow(/newer quote for the same thing replaced this one/);
    expect(await alive(shown)).toBe(false);
    // An answer to the old prompt approves nothing.
    expect(await page.post({ id: shown.id, claim: shown.claim, ok: true, value: assertion(wallet.bridge, "human", unb64(shown.args[0]), shown.args[2] as string) })).toBe(404);

    await answer(wallet.bridge, "human", (job) => expect((job as Job & { prompt: { title: string } }).prompt.title).toBe("Pay 2 USDT"));
    await expect(newer).resolves.toBeUndefined();
  });

  it("leaves a prompt for something else waiting its turn", async () => {
    const first = wallet.approve({ title: "Pay 372.75 USDT", action: "Approve", replaces: "payout-to-8813" });
    const second = wallet.approve({ title: "Swap 5 USDT", action: "Approve", replaces: "swap-usdt-cngn" });
    const third = wallet.approve({ title: "Unreplaceable", action: "Approve" });
    await answer(wallet.bridge, "human", (job) => expect((job as Job & { prompt: { title: string } }).prompt.title).toBe("Pay 372.75 USDT"));
    await expect(first).resolves.toBeUndefined();
    await answer(wallet.bridge, "human", (job) => expect((job as Job & { prompt: { title: string } }).prompt.title).toBe("Swap 5 USDT"));
    await expect(second).resolves.toBeUndefined();
    await answer(wallet.bridge, "human");
    await expect(third).resolves.toBeUndefined();
  });

  it("unlocks the registered wallet and nothing else", async () => {
    const honest = wallet.unlock();
    await answer(wallet.bridge, "human");
    await answer(wallet.bridge, "human");
    expect(await honest).toEqual(seed);

    // The audit's seed substitution: answer the unlock with outputs from another "authenticator".
    const forged = expect(wallet.unlock()).rejects.toThrow(/different wallet/);
    await answer(wallet.bridge, "attacker");
    await forged;
  });

  it("only lets the page that claimed a job answer it", async () => {
    const approving = wallet.approve({ title: "Approve payment", action: "Approve with passkey" });
    const page = client(wallet.bridge);
    const job = await page.next();
    const decline = { id: job.id, ok: false, error: { name: "PasskeyUserCancelledError", message: "Declined by the user" } };
    expect(await client(wallet.bridge).post(decline)).toBe(404);
    expect(await client(wallet.bridge).post({ ...decline, claim: "guessed" })).toBe(404);
    const value = assertion(wallet.bridge, "human", unb64(job.args[0]), APPROVAL_SALT);
    expect(await page.post({ id: job.id, claim: job.claim, ok: true, value })).toBe(200);
    await expect(approving).resolves.toBeUndefined();
  });

  it("rejects an approval key the passkey didn't produce", async () => {
    const approving = expect(wallet.approve({ title: "Approve payment", action: "Approve with passkey" })).rejects.toThrow(
      /didn't come from this wallet's passkey/,
    );
    await answer(wallet.bridge, "attacker");
    await approving;
  });

  it("records the passkey's public key at registration", () => {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "passkey.json"), "utf8"));
    expect(meta).toMatchObject({ publicKeys: [spkiOf("human")], publicKeyAlg: -7 });
  });

  it("needs the passkey's signature, not just a leaked approval key (audit M10)", async () => {
    const prompt = { title: "Approve payment", action: "Approve with passkey" };
    const ok = wallet.approve(prompt);
    await answer(wallet.bridge, "human");
    await ok;

    // Someone who learned the approval key answers with the right PRF output but signs with their own key.
    const leaked = expect(wallet.approve(prompt)).rejects.toThrow(/signature isn't from this wallet's passkey/);
    const page = client(wallet.bridge, "attacker");
    const job = await page.next();
    const forged = { ...assertion(wallet.bridge, "attacker", unb64(job.args[0]), APPROVAL_SALT), prf: b64(prf("human", APPROVAL_SALT)) };
    expect(await page.post({ id: job.id, claim: job.claim, ok: true, value: forged })).toBe(200);
    await leaked;
  });

  it("won't take an old signature for a new prompt, a missing Face ID check, or another origin", async () => {
    const prompt = { title: "Approve payment", rows: [{ label: "Amount", value: "5,000 sats" }], action: "Approve with passkey" };
    // Replay: sign the challenge of an earlier ceremony.
    const first = wallet.approve(prompt);
    const page = client(wallet.bridge, "human");
    const job1 = await page.next();
    const signed1 = assertion(wallet.bridge, "human", unb64(job1.args[0]), APPROVAL_SALT);
    await page.post({ id: job1.id, claim: job1.claim, ok: true, value: signed1 });
    await first;
    const replay = expect(wallet.approve(prompt)).rejects.toThrow(/answers a different challenge/);
    const job2 = await page.next();
    await page.post({ id: job2.id, claim: job2.claim, ok: true, value: signed1 });
    await replay;

    const noFaceId = expect(wallet.approve(prompt)).rejects.toThrow(/wasn't verified/);
    await answer(wallet.bridge, "human", undefined, { tamper: (a) => void (a.authenticatorData[32] = 0x01) });
    await noFaceId;

    const elsewhere = expect(wallet.approve(prompt)).rejects.toThrow(/came from https:\/\/evil\.example/);
    await answer(wallet.bridge, "human", undefined, { tamper: (a) => void (a.clientData.origin = "https://evil.example") });
    await elsewhere;
  });

  it("proves older wallets once with the approval key, then records the commitment", async () => {
    const meta = path.join(dir, "passkey.json");
    const { walletCheck, ...old } = JSON.parse(fs.readFileSync(meta, "utf8"));
    expect(walletCheck).toMatch(/^[0-9a-f]{64}$/);
    fs.writeFileSync(meta, JSON.stringify(old));
    await wallet.close();
    wallet = new PasskeyKeys({ dataDir: dir, openBrowser: false });
    await wallet.bridge.start();

    // The attacker answers the unlock; the proof prompt then goes only to the attacker's page.
    const forged = expect(wallet.unlock()).rejects.toThrow(/didn't come from this wallet's passkey/);
    await answer(wallet.bridge, "attacker");
    const wait = AbortSignal.timeout(300);
    await expect(client(wallet.bridge, "human").next(wait)).rejects.toThrow();
    await answer(wallet.bridge, "attacker", (job) => expect(job.args[2]).toBe(APPROVAL_SALT));
    await forged;
    expect(JSON.parse(fs.readFileSync(meta, "utf8")).walletCheck).toBeUndefined();

    const honest = wallet.unlock();
    await answer(wallet.bridge, "human");
    await answer(wallet.bridge, "human");
    expect(await honest).toEqual(seed);
    expect(JSON.parse(fs.readFileSync(meta, "utf8")).walletCheck).toBe(walletCheck);
  });
});

describe("wallets registered before signatures were checked", () => {
  let dir: string;
  let wallet: PasskeyKeys;
  const register = async (opts: Options) => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-passkey-"));
    wallet = new PasskeyKeys({ dataDir: dir, openBrowser: false });
    await wallet.bridge.start();
    const registering = wallet.register();
    registering.catch(() => {}); // Negative registration tests await the error after answering the ceremony.
    await answer(wallet.bridge, "human", undefined, opts);
    await answer(wallet.bridge, "human", undefined, opts);
    await registering;
  };
  const meta = () => JSON.parse(fs.readFileSync(path.join(dir, "passkey.json"), "utf8"));
  const approve = async (secret: string, opts: Options = {}) => {
    const done = wallet.approve({ title: "Approve payment", action: "Approve with passkey" });
    await answer(wallet.bridge, secret, undefined, opts);
    return done;
  };

  afterEach(async () => {
    await wallet.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("enroll ES256 keys during grouped registration when the browser omits the key", async () => {
    await register({ legacy: true });
    expect(meta().publicKeys).toContain(spkiOf("human"));

    await approve("human");
    // One signature leaves two candidate keys; only the real one can sign anything else.
    expect(meta().publicKeys).toContain(spkiOf("human"));
    expect(meta().publicKeys.length).toBeLessThanOrEqual(2);
    await approve("human");
    expect(meta()).toMatchObject({ publicKeys: [spkiOf("human")], publicKeyAlg: -7 });

    // From now on a leaked approval key is useless without the passkey.
    const done = expect(wallet.approve({ title: "Approve payment", action: "Approve with passkey" })).rejects.toThrow(/signature isn't/);
    const page = client(wallet.bridge, "attacker");
    const job = await page.next();
    await page.post({ id: job.id, claim: job.claim, ok: true, value: { ...assertion(wallet.bridge, "attacker", unb64(job.args[0]), APPROVAL_SALT), prf: b64(prf("human", APPROVAL_SALT)) } });
    await done;
  });

  it("refuse registration when a public key cannot be reported or recovered", async () => {
    await expect(register({ legacy: true, kind: "rsa" })).rejects.toThrow(/public key could not be verified/);
    expect(fs.existsSync(path.join(dir, "passkey.json"))).toBe(false);
  });

  it("migrate an older ES256 key only after proving the committed wallet on the same page", async () => {
    await register({});
    const { publicKeys: _keys, publicKeyAlg: _alg, ...old } = meta();
    fs.writeFileSync(path.join(dir, "passkey.json"), JSON.stringify(old));
    await wallet.close();
    wallet = new PasskeyKeys({ dataDir: dir, openBrowser: false });
    await wallet.bridge.start();
    await expect(wallet.approve({ title: "Pay", action: "Approve" })).rejects.toThrow(/locked/);
    const unlocked = wallet.unlock();
    await answer(wallet.bridge, "human");
    const outsider = client(wallet.bridge, "attacker").next(AbortSignal.timeout(100));
    await expect(outsider).rejects.toThrow();
    await answer(wallet.bridge, "human");
    await unlocked;
    expect(meta().publicKeys).toContain(spkiOf("human"));
    await approve("human");
  });

  it("check RS256 signatures when the key was recorded at registration", async () => {
    await register({ kind: "rsa" });
    expect(meta()).toMatchObject({ publicKeyAlg: -257 });
    await approve("human", { kind: "rsa" });
    const wrongKey = expect(wallet.approve({ title: "Approve payment", action: "Approve with passkey" })).rejects.toThrow(/signature isn't/);
    await answer(wallet.bridge, "human"); // signs with an EC key instead
    await wrongKey;
  });
});

describe("hosted sign-in", () => {
  it("keeps the connector secret on the page that completed sign-in", async () => {
    const bridge = new PasskeyBridge({ rpName: "Bitdrum", userName: "Bitdrum", openBrowser: false });
    await bridge.start();
    const group = crypto.randomUUID();
    try {
      const who = identifyPasskey(bridge, { title: "Sign in", action: "Continue" }, group);
      await answer(bridge, "human");
      await who;
      const shown = bridge.call("show", [], { title: "Welcome", action: "", copy: "synthetic-connector-secret" }, { group });
      await expect(client(bridge, "attacker").next(AbortSignal.timeout(100))).rejects.toThrow();
      const human = client(bridge, "human");
      const job = await human.next() as Job & { prompt: { copy: string } };
      expect(job.prompt.copy).toBe("synthetic-connector-secret");
      await human.post({ id: job.id, claim: job.claim, ok: true, value: null });
      await shown;
    } finally {
      bridge.release(group);
      await bridge.stop();
    }
  });

  it("checks the signature of whoever answers, once their key is known", async () => {
    const bridge = new PasskeyBridge({ rpName: "Bitdrum", userName: "Bitdrum", openBrowser: false });
    await bridge.start();
    try {
      const record = { approvalKeyHash: crypto.createHash("sha256").update(prf("human", APPROVAL_SALT)).digest("hex"), publicKeys: [spkiOf("human")], publicKeyAlg: -7 };
      const who = identifyPasskey(bridge, { title: "Sign in to Bitdrum", action: "Sign in with passkey" });
      await answer(bridge, "human", (job) => expect(job.args[1]).toEqual([]));
      const honest = await who;
      expect(honest.credentialId).toBe(Buffer.from(CREDENTIAL).toString("base64url"));
      expect(checkApproval(record, honest.answer, honest.expected)).toBeUndefined();

      const forged = identifyPasskey(bridge, { title: "Sign in to Bitdrum", action: "Sign in with passkey" });
      const page = client(bridge, "attacker");
      const job = await page.next();
      await page.post({ id: job.id, claim: job.claim, ok: true, value: { ...assertion(bridge, "attacker", unb64(job.args[0]), APPROVAL_SALT), prf: b64(prf("human", APPROVAL_SALT)) } });
      const leaked = await forged;
      expect(() => checkApproval(record, leaked.answer, leaked.expected)).toThrow(/signature isn't/);
    } finally {
      await bridge.stop();
    }
  });
});

describe("hosted wallets", () => {
  it("can't be created through a link the agent relays, only through sign-up", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-hosted-"));
    try {
      const rt = await createRuntime(loadConfig({ BITDRUM_HOME: home }), { origin: "https://bitdrum.example" });
      await expect(rt.session.get(2_000)).rejects.toThrow(/no Bitdrum wallet here yet/);
      expect(rt.passkeys!.bridge.busy).toBe(false);
      await rt.close();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("native passkey derivation (no wallet SDK)", () => {
  let dir: string;
  let wallet: PasskeyKeys;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-native-"));
    wallet = new PasskeyKeys({ dataDir: dir, openBrowser: false, derivation: "native" });
    await wallet.bridge.start();
  });

  afterEach(async () => {
    await wallet.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function register(opts: Options = {}) {
    const methods: string[] = [];
    const registering = wallet.register();
    await answer(wallet.bridge, "human", (j) => methods.push(j.method), opts);
    await answer(wallet.bridge, "human", (j) => { methods.push(j.method); expect(j.args[3]).toBe(WALLET_SALT); }, opts);
    return { seed: await registering, methods };
  }

  it("derives a 24-word BIP39 wallet straight from the passkey's PRF", async () => {
    const { seed, methods } = await register();
    expect(methods).toEqual(["createNative", "approve"]);
    expect(seed).toEqual({ type: "mnemonic", mnemonic: passkeyMnemonic(prf("human", WALLET_SALT)) });
    const words = (seed as { mnemonic: string }).mnemonic;
    expect(words.split(" ")).toHaveLength(24);
    expect(validateMnemonic(words, wordlist)).toBe(true);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "passkey.json"), "utf8"));
    expect(meta.derivation).toBe("native");
    expect(meta.publicKeys).toEqual([spkiOf("human")]);
  });

  it("unlocks in one ceremony and refuses another authenticator's wallet", async () => {
    const { seed } = await register();
    await wallet.close();
    wallet = new PasskeyKeys({ dataDir: dir, openBrowser: false }); // the record, not the option, decides how it unlocks
    await wallet.bridge.start();
    const unlocking = wallet.unlock();
    await answer(wallet.bridge, "human", (j) => expect([j.method, j.args[3]]).toEqual(["approve", WALLET_SALT]));
    expect(await unlocking).toEqual(seed);

    const forged = expect(wallet.unlock()).rejects.toThrow(/different wallet/);
    await answer(wallet.bridge, "attacker");
    await forged;
  });

  it("approves payments with the same approval key and signature checks", async () => {
    await register();
    const approving = wallet.approve({ title: "Approve payment", action: "Approve with passkey" });
    await answer(wallet.bridge, "human", (j) => expect(j.args[3]).toBeUndefined());
    await expect(approving).resolves.toBeUndefined();

    const forged = expect(wallet.approve({ title: "Approve payment", action: "Approve" })).rejects.toThrow(/Passkey approval failed/);
    await answer(wallet.bridge, "attacker");
    await forged;
  });

  it("recovers the public key when the browser doesn't report it", async () => {
    await register({ legacy: true });
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "passkey.json"), "utf8"));
    expect(meta.publicKeys).toContain(spkiOf("human"));
  });
});

describe("opening the link when an older tab holds the prompt", () => {
  let dir: string;
  let wallet: PasskeyKeys;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-takeover-"));
    wallet = new PasskeyKeys({ dataDir: dir, openBrowser: false });
    await wallet.bridge.start();
    const registering = wallet.register();
    await answer(wallet.bridge, "owner");
    await answer(wallet.bridge, "owner");
    await registering;
  });
  afterEach(async () => {
    await wallet.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const approval = () => { const p = wallet.approve({ title: "Approve payment", action: "Approve" }); p.catch(() => {}); return p; };
  const quiet = async (page: ReturnType<typeof client>) => {
    const ctl = new AbortController();
    const poll = page.next(ctl.signal).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 40));
    ctl.abort();
    return poll;
  };

  it("shows the prompt in the tab just opened, and the old tab can no longer answer", async () => {
    const approving = approval();
    const oldTab = client(wallet.bridge, "old-tab");
    const held = await oldTab.next();
    const newTab = client(wallet.bridge, "new-tab");
    const moved = await newTab.next();
    expect(moved.id).toBe(held.id);
    expect(moved.claim).not.toBe(held.claim);
    expect(await oldTab.post({ id: held.id, claim: held.claim, ok: true, value: assertion(wallet.bridge, "owner", unb64(held.args[0]), APPROVAL_SALT) })).toBe(404);
    expect(await newTab.post({ id: moved.id, claim: moved.claim, ok: true, value: assertion(wallet.bridge, "owner", unb64(moved.args[0]), APPROVAL_SALT) })).toBe(200);
    await approving;
  });

  it("still needs the passkey after moving", async () => {
    const approving = approval();
    await client(wallet.bridge, "human-tab").next();
    const intruder = client(wallet.bridge, "agent-page");
    const job = await intruder.next();
    await intruder.post({ id: job.id, claim: job.claim, ok: true, value: assertion(wallet.bridge, "stranger", unb64(job.args[0]), APPROVAL_SALT) });
    await expect(approving).rejects.toThrow(/didn't come from this wallet's passkey/);
  });

  it("doesn't move a prompt just because an idle tab polled again", async () => {
    const idle = client(wallet.bridge, "idle-tab");
    await quiet(idle);
    const approving = approval();
    const holder = client(wallet.bridge, "holder-tab");
    const held = await holder.next();
    expect(await quiet(idle)).toBeUndefined();
    expect(await holder.post({ id: held.id, claim: held.claim, ok: true, value: assertion(wallet.bridge, "owner", unb64(held.args[0]), APPROVAL_SALT) })).toBe(200);
    await approving;
  });

  it("never moves a ceremony that has already had an answer", async () => {
    const group = crypto.randomUUID();
    const first = wallet.bridge.call("show", [], { title: "One", action: "" }, { group });
    const human = client(wallet.bridge, "human");
    const a = await human.next();
    await human.post({ id: a.id, claim: a.claim, ok: true, value: null });
    await first;
    const second = wallet.bridge.call("approve", [b64(new Uint8Array(32)), [], APPROVAL_SALT], { title: "Two", action: "Go" }, { group });
    second.catch(() => {});
    const held = await human.next();
    expect(held.method).toBe("approve");
    expect(await quiet(client(wallet.bridge, "fresh-page"))).toBeUndefined();
    await human.post({ id: held.id, claim: held.claim, ok: false, error: { name: "PasskeyUserCancelledError", message: "no" } });
    wallet.bridge.release(group);
  });

  it("never moves a passkey being created", async () => {
    const creating = wallet.bridge.call("createNative", [[]], { title: "Create", action: "Create" });
    creating.catch(() => {});
    const holder = client(wallet.bridge, "creator");
    const job = await holder.next();
    expect(await quiet(client(wallet.bridge, "fresh-page"))).toBeUndefined();
    await holder.post({ id: job.id, claim: job.claim, ok: false, error: { name: "PasskeyUserCancelledError", message: "no" } });
  });

  it("asks to unlock when the link is opened on a locked wallet", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-locked-"));
    fs.mkdirSync(path.join(home, "regtest"), { recursive: true });
    fs.copyFileSync(path.join(dir, "passkey.json"), path.join(home, "regtest", "passkey.json"));
    const rt = await createRuntime(loadConfig({ BITDRUM_HOME: home, BITDRUM_NETWORK: "regtest", BITDRUM_DESKTOP_NOTIFY: "0" }), { origin: "http://localhost:4999", openBrowser: false });
    try {
      expect(rt.session.status().unlocking).toBe(false);
      const url = new URL(rt.passkeys!.bridge.url);
      const res = { headers: { "x-bitdrum-token": url.searchParams.get("t")!, "x-bitdrum-page": "fresh" } };
      const reply = await new Promise<{ id: string | null; method?: string }>((resolve, reject) => {
        const out = {
          headersSent: false, destroyed: false, writableEnded: false, socket: { destroyed: false },
          once() { return out; }, off() { return out; },
          writeHead() { return out; },
          end(body: string) { resolve(JSON.parse(body)); return out; },
        };
        rt.passkeys!.bridge.handle({ url: "/api/next", method: "GET", headers: res.headers } as never, out as never).catch(reject);
      });
      expect(reply.id).toEqual(expect.any(String));
      expect(["deriveSeeds", "approve"]).toContain(reply.method);
      expect(rt.session.status().unlocking).toBe(true);
    } finally {
      await rt.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("the sender form on the passkey page", () => {
  const PERSON: NairaSender = { firstName: "Adaeze", lastName: "Obi", email: "adaeze@example.com", phone: "+2348012345678", birthDate: "14-02-1990", line1: "12 Marina Road", line2: "", city: "Lagos", state: "Lagos", postalCode: "101233", acceptedTerms: true };
  const PROMPT = { title: "Who is sending this payout?", detail: ["Bitdrum's words"], action: "Save with passkey" };
  let dir: string;
  let wallet: PasskeyKeys;
  /** What reached the step that hands details to Textile. */
  let accepted: NairaSender[];
  let reply: string | undefined;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-sender-"));
    wallet = new PasskeyKeys({ dataDir: dir, openBrowser: false });
    await wallet.bridge.start();
    const registering = wallet.register();
    await answer(wallet.bridge, "owner");
    await answer(wallet.bridge, "owner");
    await registering;
    accepted = [];
    reply = undefined;
  });
  afterEach(async () => {
    await wallet.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Marked handled at once: some tests only look at how the form ended after their next request. */
  const watched = <T>(p: Promise<T>) => { p.catch(() => {}); return p; };
  const open = () => watched(wallet.collectSender(PROMPT, async (d) => { accepted.push(d); return reply; }));
  const signed = (secret: string, job: Job, shown: NairaSender, opts: Options = {}) =>
    assertion(wallet.bridge, secret, senderChallenge(unb64(job.args[0]), shown), job.args[2] as string, opts);
  /** Like the page: posts the answer and reads the verdict only this page gets. */
  async function submit(job: Job, value: unknown, page = "human") {
    const url = new URL(wallet.bridge.url);
    const res = await fetch(`${url.origin}/api/result`, {
      method: "POST",
      headers: { "x-bitdrum-token": url.searchParams.get("t")!, "x-bitdrum-page": page, "Content-Type": "application/json" },
      body: JSON.stringify({ id: job.id, claim: job.claim, ok: true, value }),
    });
    return { status: res.status, body: (await res.json()) as { ok: boolean; retry?: boolean; message?: string; error?: string } };
  }

  it("takes the details signed by this wallet's passkey, with none of them in the job", async () => {
    const form = open();
    const job = await client(wallet.bridge).next();
    expect(job.method).toBe("senderDetails");
    expect(JSON.stringify(job)).not.toContain(PERSON.email);
    expect((await submit(job, { details: PERSON, proof: signed("owner", job, PERSON) })).body.ok).toBe(true);
    await form;
    expect(accepted).toEqual([PERSON]);
  });

  it("refuses an answer with no passkey behind it, which is all an agent holding the link can send", async () => {
    const form = open();
    const job = await client(wallet.bridge, "agent").next();
    const out = await submit(job, { details: PERSON }, "agent");
    expect(out.body.ok).toBe(false);
    expect(out.body.retry).toBeUndefined();
    await expect(form).rejects.toThrow(/malformed/);
    expect(accepted).toEqual([]);
  });

  it("refuses another passkey", async () => {
    const form = open();
    const job = await client(wallet.bridge).next();
    await submit(job, { details: PERSON, proof: signed("stranger", job, PERSON) });
    await expect(form).rejects.toThrow(/didn't come from this wallet's passkey/);
    expect(accepted).toEqual([]);
  });

  it("refuses details that differ from what the passkey signed", async () => {
    const form = open();
    const job = await client(wallet.bridge).next();
    const changed = { ...PERSON, email: "attacker@example.com" };
    await submit(job, { details: changed, proof: signed("owner", job, PERSON) });
    await expect(form).rejects.toThrow(/different challenge/);
    expect(accepted).toEqual([]);
  });

  it("refuses a signature from an earlier form", async () => {
    const first = open();
    const old = await client(wallet.bridge).next();
    const proof = signed("owner", old, PERSON);
    await submit(old, { details: PERSON, proof });
    await first;
    const second = open();
    const job = await client(wallet.bridge).next();
    await submit(job, { details: PERSON, proof });
    await expect(second).rejects.toThrow(/different challenge/);
    expect(accepted).toHaveLength(1);
  });

  it("refuses a signature from an ordinary approval", async () => {
    const form = open();
    const job = await client(wallet.bridge).next();
    const proof = assertion(wallet.bridge, "owner", new Uint8Array(32).fill(1), job.args[2] as string);
    await submit(job, { details: PERSON, proof });
    await expect(form).rejects.toThrow(/different challenge/);
  });

  it("keeps the form open with a message when a field or Busha says no, for that page alone", async () => {
    const form = open();
    const job = await client(wallet.bridge).next();
    const typo = await submit(job, { details: { ...PERSON, birthDate: "31-02-1990" }, proof: signed("owner", job, PERSON) });
    expect(typo.body).toEqual({ ok: false, retry: true, message: "Check your date of birth." });
    expect(accepted).toEqual([]);

    reply = "Busha wants a different postal code.";
    const refused = await submit(job, { details: PERSON, proof: signed("owner", job, PERSON) });
    expect(refused.body).toEqual({ ok: false, retry: true, message: reply });
    expect(wallet.bridge.busy).toBe(true);

    reply = undefined;
    const fixed = { ...PERSON, postalCode: "100001" };
    expect((await submit(job, { details: fixed, proof: signed("owner", job, fixed) })).body.ok).toBe(true);
    await form;
    expect(accepted.at(-1)).toEqual(fixed);
  });

  it("takes one answer at a time", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const form = wallet.collectSender(PROMPT, async (d) => { accepted.push(d); await held; return undefined; });
    const job = await client(wallet.bridge).next();
    const value = { details: PERSON, proof: signed("owner", job, PERSON) };
    const first = submit(job, value);
    await new Promise((r) => setTimeout(r, 30));
    expect((await submit(job, value)).status).toBe(409);
    release();
    expect((await first).body.ok).toBe(true);
    await form;
    expect(accepted).toHaveLength(1);
  });

  it("only the page that claimed the form can answer it", async () => {
    const form = open();
    const job = await client(wallet.bridge).next();
    expect((await submit({ ...job, claim: "guess" }, { details: PERSON, proof: signed("owner", job, PERSON) })).status).toBe(404);
    expect(accepted).toEqual([]);
    await submit(job, { details: PERSON, proof: signed("owner", job, PERSON) });
    await form;
  });

  it("hands an unfinished form to the next page when its page goes away", async () => {
    const form = open();
    const first = client(wallet.bridge, "before-reload");
    const job = await first.next();
    expect(await first.post({ id: job.id, claim: "guess", release: true })).toBe(404);
    expect(await first.post({ id: job.id, claim: job.claim, release: true })).toBe(200);
    expect(await first.post({ id: job.id, claim: job.claim, ok: true, value: {} })).toBe(404);
    const again = await client(wallet.bridge, "after-reload").next();
    expect(again.id).toBe(job.id);
    expect(again.claim).not.toBe(job.claim);
    expect((await submit(again, { details: PERSON, proof: signed("owner", again, PERSON) }, "after-reload")).body.ok).toBe(true);
    await form;
    expect(accepted).toEqual([PERSON]);
  });

  it("doesn't treat a release of an ordinary approval as an answer", async () => {
    const approving = watched(wallet.approve({ title: "Approve payment", action: "Approve" }));
    const page = client(wallet.bridge);
    const job = await page.next();
    expect(await page.post({ id: job.id, claim: job.claim, release: true })).toBe(400);
    expect(wallet.bridge.busy).toBe(true);
    await page.post({ id: job.id, claim: job.claim, ok: false, error: { name: "PasskeyUserCancelledError", message: "no" } });
    await expect(approving).rejects.toThrow(/declined/);
  });

  it("says so when the human closes it", async () => {
    const form = open();
    const page = client(wallet.bridge);
    const job = await page.next();
    await page.post({ id: job.id, claim: job.claim, ok: false, error: { name: "PasskeyUserCancelledError", message: "Declined by the user" } });
    await expect(form).rejects.toThrow(/closed the form/);
    expect(accepted).toEqual([]);
  });

  it("needs an unlocked wallet", async () => {
    const locked = new PasskeyKeys({ dataDir: dir, openBrowser: false });
    await expect(locked.collectSender(PROMPT, async () => undefined)).rejects.toThrow(/locked/);
    await locked.close();
  });

  describe("the way to Busha's ID check", () => {
    const LINK = { open: "https://in.sumsub.com/websdk/p/secret-session-token", notes: ["Busha's reason"] };
    const IDENTITY = { title: "Verify your identity with Busha", detail: ["Bitdrum's words"], action: "Continue with passkey" };
    let asked: number;
    beforeEach(() => { asked = 0; });
    const check = (answer: string | typeof LINK = LINK) => watched(wallet.openIdentityCheck(IDENTITY, async () => { asked++; return answer; }));
    const proofFor = (job: Job, secret = "owner") => assertion(wallet.bridge, secret, unb64(job.args[0]), job.args[2] as string);
    async function send(job: Job, value: unknown, page = "human") {
      const url = new URL(wallet.bridge.url);
      const res = await fetch(`${url.origin}/api/result`, {
        method: "POST",
        headers: { "x-bitdrum-token": url.searchParams.get("t")!, "x-bitdrum-page": page, "Content-Type": "application/json" },
        body: JSON.stringify({ id: job.id, claim: job.claim, ok: true, value }),
      });
      return { status: res.status, text: await res.text() };
    }

    it("puts no link in the job, and gives it only to the page that signed", async () => {
      const opening = check();
      const job = await client(wallet.bridge).next();
      expect(job.method).toBe("identityCheck");
      expect(JSON.stringify(job)).not.toContain("secret-session-token");
      expect(asked).toBe(0);
      const out = await send(job, { proof: proofFor(job) });
      expect(JSON.parse(out.text)).toEqual({ ok: true, ...LINK });
      await opening;
      expect(asked).toBe(1);
    });

    it("gives an agent holding the page link nothing", async () => {
      const opening = check();
      const job = await client(wallet.bridge, "agent").next();
      const out = await send(job, {}, "agent");
      expect(out.text).not.toContain("secret-session-token");
      expect(JSON.parse(out.text).ok).toBe(false);
      await expect(opening).rejects.toThrow(/malformed/);
      expect(asked).toBe(0);
    });

    it("refuses another passkey", async () => {
      const opening = check();
      const job = await client(wallet.bridge).next();
      const out = await send(job, { proof: proofFor(job, "stranger") });
      expect(out.text).not.toContain("secret-session-token");
      await expect(opening).rejects.toThrow(/didn't come from this wallet's passkey/);
      expect(asked).toBe(0);
    });

    it("refuses a signature from an earlier prompt", async () => {
      const first = check();
      const old = await client(wallet.bridge).next();
      const proof = proofFor(old);
      await send(old, { proof });
      await first;
      const second = check();
      const job = await client(wallet.bridge).next();
      const out = await send(job, { proof });
      expect(out.text).not.toContain("secret-session-token");
      await expect(second).rejects.toThrow(/different challenge/);
      expect(asked).toBe(1);
    });

    it("lets the human try again when Textile can't answer", async () => {
      const opening = check("Textile is busy right now. Try again in a minute.");
      const job = await client(wallet.bridge).next();
      expect(JSON.parse((await send(job, { proof: proofFor(job) })).text)).toEqual({ ok: false, retry: true, message: "Textile is busy right now. Try again in a minute." });
      await wallet.bridge.stop();
      await expect(opening).rejects.toThrow();
    });

    it("hands the prompt to the next page when its page goes away", async () => {
      const opening = check();
      const first = client(wallet.bridge, "before-reload");
      const job = await first.next();
      expect(await first.post({ id: job.id, claim: job.claim, release: true })).toBe(200);
      const again = await client(wallet.bridge, "after-reload").next();
      expect(again.id).toBe(job.id);
      expect(JSON.parse((await send(again, { proof: proofFor(again) }, "after-reload")).text).open).toBe(LINK.open);
      await opening;
    });

    it("needs an unlocked wallet", async () => {
      const locked = new PasskeyKeys({ dataDir: dir, openBrowser: false });
      await expect(locked.openIdentityCheck(IDENTITY, async () => LINK)).rejects.toThrow(/locked/);
      await locked.close();
    });

    it("reaches the page through the real server's wiring", async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-identity-"));
      fs.mkdirSync(path.join(home, "regtest"), { recursive: true });
      fs.copyFileSync(path.join(dir, "passkey.json"), path.join(home, "regtest", "passkey.json"));
      const rt = await createRuntime(loadConfig({ BITDRUM_HOME: home, BITDRUM_NETWORK: "regtest", BITDRUM_DESKTOP_NOTIFY: "0" }), { openBrowser: false });
      try {
        rt.session.get = (async () => ({ nairaPayouts: { senderRegistered: async () => true, identityState: async () => "unverified", identityPage: async () => LINK } })) as never;
        const bridge = rt.passkeys!.bridge;
        const unlocking = rt.passkeys!.unlock();
        await answer(bridge, "owner");
        await answer(bridge, "owner");
        await unlocking;
        const opening = rt.service.nairaVerifyIdentity();
        const page = client(bridge);
        const job = await page.next();
        expect(job.method).toBe("identityCheck");
        expect(await page.post({ id: job.id, claim: job.claim, ok: true, value: { proof: assertion(bridge, "owner", unb64(job.args[0]), job.args[2] as string) } })).toBe(200);
        expect(await opening).toMatchObject({ verified: false, status: "opened" });
      } finally {
        await rt.close();
        fs.rmSync(home, { recursive: true, force: true });
      }
    });
  });

  describe("on a passphrase wallet", () => {
    const PHRASE = "correct horse battery staple";
    let phraseDir: string;
    let keys: PassphraseKeys;

    beforeEach(async () => {
      phraseDir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-sender-phrase-"));
      createSeed(phraseDir, PHRASE);
      keys = new PassphraseKeys({ dataDir: phraseDir, openBrowser: false });
      await keys.bridge.start();
      const unlocking = keys.unlock();
      const page = client(keys.bridge);
      const job = await page.next();
      await page.post({ id: job.id, claim: job.claim, ok: true, value: PHRASE });
      await unlocking;
    });
    afterEach(async () => {
      await keys.close();
      fs.rmSync(phraseDir, { recursive: true, force: true });
    });

    const post = async (job: Job, value: unknown) => {
      const url = new URL(keys.bridge.url);
      const res = await fetch(`${url.origin}/api/result`, {
        method: "POST",
        headers: { "x-bitdrum-token": url.searchParams.get("t")!, "x-bitdrum-page": "human", "Content-Type": "application/json" },
        body: JSON.stringify({ id: job.id, claim: job.claim, ok: true, value }),
      });
      return (await res.json()) as { ok: boolean; retry?: boolean };
    };

    it("takes the details with the right passphrase", async () => {
      const form = watched(keys.collectSender(PROMPT, async (d) => { accepted.push(d); return undefined; }));
      const job = await client(keys.bridge).next();
      expect((await post(job, { details: PERSON, passphrase: PHRASE })).ok).toBe(true);
      await form;
      expect(accepted).toEqual([PERSON]);
    });

    it("gives the ID check's link only for the right passphrase", async () => {
      const link = { open: "https://in.sumsub.com/websdk/p/secret-session-token", notes: [] };
      const prompt = { title: "Verify your identity with Busha", action: "Continue" };
      const opening = watched(keys.openIdentityCheck(prompt, async () => link));
      const job = await client(keys.bridge).next();
      expect(job.method).toBe("identityCheck");
      expect(await post(job, { passphrase: PHRASE })).toEqual({ ok: true, ...link });
      await opening;

      const guessing = watched(keys.openIdentityCheck(prompt, async () => link));
      const next = await client(keys.bridge).next();
      const out = await post(next, { passphrase: "a guess" });
      expect(out.ok).toBe(false);
      expect(JSON.stringify(out)).not.toContain("secret-session-token");
      await expect(guessing).rejects.toThrow(/Wrong passphrase/);
    });

    it("reaches the page through the real server's wiring", async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-identity-phrase-"));
      const config = loadConfig({ BITDRUM_HOME: home, BITDRUM_KEYS: "mnemonic", BITDRUM_NETWORK: "regtest", BITDRUM_DESKTOP_NOTIFY: "0" });
      createSeed(config.dataDir, PHRASE);
      const rt = await createRuntime(config, { openBrowser: false });
      try {
        const link = { open: "https://in.sumsub.com/websdk/p/secret-session-token", notes: [] };
        rt.session.get = (async () => ({ nairaPayouts: { senderRegistered: async () => true, identityState: async () => "unverified", identityPage: async () => link } })) as never;
        const page = client(rt.passphrases!.bridge);
        const unlocking = rt.passphrases!.unlock();
        const first = await page.next();
        await page.post({ id: first.id, claim: first.claim, ok: true, value: PHRASE });
        await unlocking;
        const opening = rt.service.nairaVerifyIdentity();
        const job = await page.next();
        expect(job.method).toBe("identityCheck");
        expect(await page.post({ id: job.id, claim: job.claim, ok: true, value: { passphrase: PHRASE } })).toBe(200);
        expect(await opening).toMatchObject({ verified: false, status: "opened" });
      } finally {
        await rt.close();
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    it("ends the form on a wrong passphrase, so its link can't be used to keep guessing", async () => {
      const form = watched(keys.collectSender(PROMPT, async (d) => { accepted.push(d); return undefined; }));
      const job = await client(keys.bridge).next();
      const out = await post(job, { details: PERSON, passphrase: "a guess" });
      expect(out.ok).toBe(false);
      expect(out.retry).toBeUndefined();
      await expect(form).rejects.toThrow(/Wrong passphrase/);
      expect((await post(job, { details: PERSON, passphrase: PHRASE })).ok).toBe(false);
      expect(accepted).toEqual([]);
    });
  });
});
