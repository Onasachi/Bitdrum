import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Interface, Transaction, getAddress } from "ethers";
import { PasskeyKeys } from "../src/passkey/index.js";
import type { PasskeyBridge } from "../src/passkey/bridge.js";
import { breezMnemonic, deriveWalletKeys } from "../src/signer/keys.js";
import { custodyAnswer, type CustodyRequest } from "../src/signer/custody.js";
import { evmTxFromJson, evmTxToJson, signEvmTransaction } from "../src/signer/sign.js";
import { PlanLedger } from "../src/signer/verify.js";
import type { SignPlan } from "../src/signer/plan.js";
import type { SignJob } from "../src/signer/remote.js";

const APPROVAL_SALT = "lightpay/payment-approval/v1";
const CREDENTIAL = new Uint8Array([7, 7, 7]);
const b64 = (bytes: Uint8Array) => ({ $b64: Buffer.from(bytes).toString("base64") });
const unb64 = (v: unknown) => new Uint8Array(Buffer.from((v as { $b64: string }).$b64, "base64"));
/** A stand-in authenticator, as in passkey.test.ts: PRF output = sha256(secret:salt), ES256 signatures. */
const prf = (secret: string, salt: string) => new Uint8Array(crypto.createHash("sha256").update(`${secret}:${salt}`).digest());
const keyPairs = new Map<string, { publicKey: crypto.KeyObject; privateKey: crypto.KeyObject }>();
const keyOf = (secret: string) => {
  if (!keyPairs.has(secret)) keyPairs.set(secret, crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }));
  return keyPairs.get(secret)!;
};
const spkiOf = (secret: string) => keyOf(secret).publicKey.export({ format: "der", type: "spki" }).toString("base64");

interface Job {
  id: string;
  claim: string;
  method: string;
  args: unknown[];
}

function assertion(bridge: PasskeyBridge, secret: string, challenge: Uint8Array, salt: string) {
  const authenticatorData = Buffer.concat([crypto.createHash("sha256").update(bridge.rpId).digest(), Buffer.from([0x05, 0, 0, 0, 0])]);
  const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: Buffer.from(challenge).toString("base64url"), origin: bridge.origin }));
  const signed = Buffer.concat([authenticatorData, crypto.createHash("sha256").update(clientDataJSON).digest()]);
  return {
    prf: b64(prf(secret, salt)),
    credentialId: b64(CREDENTIAL),
    authenticatorData: b64(authenticatorData),
    clientDataJSON: b64(clientDataJSON),
    signature: b64(crypto.sign("sha256", signed, keyOf(secret).privateKey)),
  };
}

function client(bridge: PasskeyBridge, page: string) {
  const url = new URL(bridge.url);
  const headers = { "x-bitdrum-token": url.searchParams.get("t")!, "x-bitdrum-page": page };
  return {
    async next(signal?: AbortSignal): Promise<Job> {
      return (await fetch(`${url.origin}/api/next`, { headers, signal })).json() as Promise<Job>;
    },
    async post(body: Record<string, unknown>): Promise<number> {
      return (await fetch(`${url.origin}/api/result`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) })).status;
    },
  };
}

/** Registration ceremonies, answered as the human's authenticator (passkey.test.ts's `answer`). */
async function register(bridge: PasskeyBridge, secret: string): Promise<void> {
  for (let i = 0; i < 2; i++) {
    const page = client(bridge, secret);
    const job = await page.next();
    let value: unknown;
    if (job.method === "approve") value = assertion(bridge, secret, unb64(job.args[0]), job.args[2] as string);
    else {
      const salts = (job.method === "createPasskey" ? job.args[1] : job.args[0]) as string[];
      const seeds = salts.map((s) => b64(prf(secret, s)));
      value = job.method === "createPasskey" ? { credential: { credentialId: b64(CREDENTIAL) }, seeds, publicKey: { $b64: spkiOf(secret) }, publicKeyAlg: -7 } : { seeds, credentialId: b64(CREDENTIAL) };
    }
    expect(await page.post({ id: job.id, claim: job.claim, ok: true, value })).toBe(200);
  }
}

/**
 * The self-custodial page: one ceremony evaluates the approval salt and the
 * wallet label; it keeps the wallet PRF, derives the keys itself, and answers
 * with addresses and proofs only. Then it answers signing jobs for its plan.
 */
class CustodyPage {
  private ledger?: PlanLedger;
  private keys?: ReturnType<typeof deriveWalletKeys>;
  readonly http: ReturnType<typeof client>;

  constructor(
    private readonly bridge: PasskeyBridge,
    readonly secret: string,
    private readonly misbehave: { sendWalletPrf?: boolean; claimOther?: boolean } = {},
  ) {
    this.http = client(bridge, secret);
  }

  async approve(): Promise<Job> {
    const job = await this.http.next();
    expect(job.method).toBe("approve");
    const walletSalt = job.args[3] as string;
    const { custody } = job.args[4] as { custody: CustodyRequest & { plan?: SignPlan } };
    const walletPrf = prf(this.secret, walletSalt);
    const mnemonic = breezMnemonic(walletPrf);
    this.keys = deriveWalletKeys(mnemonic);
    let answer = await custodyAnswer(this.keys, mnemonic, custody);
    if (this.misbehave.claimOther) answer = { ...answer, addresses: { ...answer.addresses, evm: getAddress("0x2222222222222222222222222222222222222222") } };
    if (custody.plan) this.ledger = new PlanLedger(custody.plan, answer.addresses, "mainnet");
    const value = { ...assertion(this.bridge, this.secret, unb64(job.args[0]), job.args[2] as string), custody: answer, ...(this.misbehave.sendWalletPrf ? { walletPrf: b64(walletPrf) } : {}) };
    expect(await this.http.post({ id: job.id, claim: job.claim, ok: true, value })).toBe(200);
    return job;
  }

  async signNext(): Promise<void> {
    const job = await this.http.next();
    expect(job.method).toBe("sign");
    const request = job.args[0] as SignJob;
    if (request.kind !== "evm") throw new Error("only EVM in this test");
    const tx = evmTxFromJson(request.tx);
    try {
      this.ledger!.checkEvmTx({ opId: `${tx.chainId}:${tx.nonce}`, tx });
    } catch (err) {
      expect(await this.http.post({ id: job.id, claim: job.claim, ok: false, error: { name: "Refused", message: (err as Error).message } })).toBe(200);
      return;
    }
    expect(await this.http.post({ id: job.id, claim: job.claim, ok: true, value: await signEvmTransaction(tx, this.keys!.evm.privateKey) })).toBe(200);
  }
}

const BSC_USDT = getAddress("0x55d398326f99059fF775485246999027B3197955");
const PAYEE = getAddress("0x1111111111111111111111111111111111111111");
const ERC20 = new Interface(["function transfer(address,uint256)"]);
const plan: SignPlan = {
  id: "pay_1",
  expiresAt: Date.now() + 600_000,
  spends: [{ chainId: 56, token: BSC_USDT, to: { address: PAYEE }, maxUnits: (10n ** 18n).toString() }],
  swaps: [],
  gas: [{ chainId: 56, asset: "native", maxUnits: (10n ** 15n).toString() }],
  tron: [],
  proofs: false,
};
const transfer = (to: string, units: bigint) =>
  evmTxToJson({ type: 2, chainId: 56, nonce: 0, to: BSC_USDT, value: 0n, data: ERC20.encodeFunctionData("transfer", [to, units]), gasLimit: 65_000n, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1n });
const prompt = { title: "Pay 1 USDT", rows: [{ label: "To", value: PAYEE }], action: "Approve with passkey", tone: "pay" as const };

describe("a self-custodial approval: the page keeps the keys", { timeout: 30_000 }, () => {
  let dir: string;
  let wallet: PasskeyKeys;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-custody-"));
    wallet = new PasskeyKeys({ dataDir: dir, openBrowser: false });
    await wallet.bridge.start();
    const registering = wallet.register();
    await register(wallet.bridge, "human");
    await registering;
  });

  afterEach(async () => {
    await wallet.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("approves and learns only the proven addresses, without the wallet's key", async () => {
    const page = new CustodyPage(wallet.bridge, "human");
    const approving = wallet.approveCustody(prompt, "g1", plan);
    const job = await page.approve();
    const expected = deriveWalletKeys(breezMnemonic(prf("human", job.args[3] as string)));
    await expect(approving).resolves.toEqual({ evm: expected.evm.address, tron: expected.tron.address });
    expect(JSON.stringify(job.args)).not.toContain("walletPrf");
  });

  it("sends the payment's signing jobs only to the page that approved it", async () => {
    const page = new CustodyPage(wallet.bridge, "human");
    const approving = wallet.approveCustody(prompt, "g1", plan);
    await page.approve();
    const { evm } = await approving;

    const signing = wallet.pageSigner.sign("g1", { kind: "evm", planId: "pay_1", tx: transfer(PAYEE, 10n ** 18n) });
    // Another tab with the link gets nothing: the job belongs to the approving page.
    const intruder = client(wallet.bridge, "intruder");
    const stop = new AbortController();
    const peek = await Promise.race([intruder.next(stop.signal).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 300))]);
    stop.abort();
    expect(peek === null || (peek as Job).id === null).toBe(true);
    await page.signNext();
    expect(Transaction.from(await signing).from).toBe(evm);

    const refused = expect(wallet.pageSigner.sign("g1", { kind: "evm", planId: "pay_1", tx: transfer(getAddress("0x2222222222222222222222222222222222222222"), 1n) })).rejects.toThrow(/someone you didn't approve/);
    await page.signNext();
    await refused;
  });

  it("refuses a page that sends the wallet's key, a forged passkey, or addresses its keys don't prove", async () => {
    const leaky = expect(wallet.approveCustody(prompt, "g1", plan)).rejects.toThrow(/sent the wallet's key/);
    await new CustodyPage(wallet.bridge, "human", { sendWalletPrf: true }).approve();
    await leaky;

    const forged = expect(wallet.approveCustody(prompt, "g2", plan)).rejects.toThrow(/didn't come from this wallet's passkey/);
    await new CustodyPage(wallet.bridge, "attacker").approve();
    await forged;

    const swapped = expect(wallet.approveCustody(prompt, "g3", plan)).rejects.toThrow(/doesn't hold/);
    await new CustodyPage(wallet.bridge, "human", { claimOther: true }).approve();
    await swapped;
  });
});
