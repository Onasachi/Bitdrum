import { describe, expect, it } from "vitest";
import crypto from "node:crypto";
import { Interface, Transaction, getAddress } from "ethers";
import { deriveWalletKeys } from "../src/signer/keys.js";
import { checkCustodyAnswer, custodyAnswer, walletCheckOf } from "../src/signer/custody.js";
import { RemoteEvmSigner, signTronPermitRemotely, signingScope, type PageSigner, type SignJob } from "../src/signer/remote.js";
import { PlanLedger } from "../src/signer/verify.js";
import type { SignPlan } from "../src/signer/plan.js";
import { evmTxFromJson, signEvmTransaction, signEvmTypedData, signTronPermit, type TronPermit } from "../src/signer/sign.js";
import { UserError } from "../src/errors.js";

// BIP-39's public test phrase: nothing here is a secret.
const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const keys = deriveWalletKeys(PHRASE);
const other = deriveWalletKeys("legal winner thank year wave sausage worth useful legal winner thank yellow");
const NOW = 1_795_000_000_000;
const BSC_USDT = getAddress("0x55d398326f99059fF775485246999027B3197955");
const PAYEE = getAddress("0x1111111111111111111111111111111111111111");
const ERC20 = new Interface(["function transfer(address,uint256)"]);
const RECEIVER = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";

const plan: SignPlan = {
  id: "pay_1",
  expiresAt: NOW + 600_000,
  spends: [{ chainId: 56, token: BSC_USDT, to: { address: PAYEE }, maxUnits: (2n * 10n ** 18n).toString() }],
  swaps: [],
  gas: [{ chainId: 56, asset: "native", maxUnits: (10n ** 15n).toString() }],
  tron: [{ to: RECEIVER, maxUnits: "2500000", maxFeeUnits: "1000000" }],
  proofs: true,
};

/** Stands in for the passkey page: it holds the keys and the plan it showed, checks every job, and signs. */
class FakePage implements PageSigner {
  readonly jobs: SignJob[] = [];
  private readonly ledgers = new Map<string, PlanLedger>();
  answer?: (raw: string) => string | Promise<string>;
  signWith = keys;

  approve(p: SignPlan): void {
    this.ledgers.set(p.id, new PlanLedger(p, { evm: keys.evm.address, tron: keys.tron.address }, "mainnet", () => NOW));
  }

  async sign(_group: string, job: SignJob): Promise<string> {
    this.jobs.push(job);
    const ledger = this.ledgers.get(job.planId);
    if (!ledger) throw new Error("no approval for that plan on this page");
    if (job.kind === "evm") {
      const tx = evmTxFromJson(job.tx);
      ledger.checkEvmTx({ opId: `${tx.chainId}:${tx.nonce}`, tx });
      const raw = await signEvmTransaction(tx, this.signWith.evm.privateKey);
      return this.answer ? this.answer(raw) : raw;
    }
    if (job.kind === "typed") {
      ledger.checkTypedData(job.data);
      return signEvmTypedData(job.data, this.signWith.evm.privateKey);
    }
    ledger.checkTronPermit({ opId: String(job.permit.message.nonce), permit: job.permit, use: job.use });
    return signTronPermit(job.permit, this.signWith.tron.privateKey);
  }
}

const transfer = (to: string, amount: bigint, nonce = 1) => ({
  type: 2 as const,
  chainId: 56,
  nonce,
  to: BSC_USDT,
  value: 0n,
  data: ERC20.encodeFunctionData("transfer", [to, amount]),
  gasLimit: 65_000n,
  maxFeePerGas: 1_000_000_000n,
  maxPriorityFeePerGas: 100_000_000n,
});
const inScope = <T>(work: () => Promise<T>) => signingScope.run({ planId: "pay_1", group: "g1" }, work);

describe("a page proves which wallet it derived, without handing over keys", () => {
  const nonce = crypto.randomBytes(32).toString("hex");

  it("uses the same commitment the server made at registration", () => {
    const server = crypto.createHash("sha256").update(`bitdrum/wallet-check/v1\nmnemonic\n${PHRASE}\n`).digest("hex");
    expect(walletCheckOf(PHRASE)).toBe(server);
  });

  it("accepts addresses proven by both keys over the server's nonce", async () => {
    const answer = await custodyAnswer(keys, PHRASE, { nonce, bytes: 16 });
    expect(JSON.stringify(answer)).not.toContain(PHRASE.split(" ")[0]!.repeat(2));
    expect(checkCustodyAnswer(answer, nonce, walletCheckOf(PHRASE))).toEqual({ evm: keys.evm.address, tron: keys.tron.address });
  });

  it("refuses another nonce, another wallet, or addresses its keys don't prove", async () => {
    const answer = await custodyAnswer(keys, PHRASE, { nonce, bytes: 16 });
    expect(() => checkCustodyAnswer(answer, crypto.randomBytes(32).toString("hex"), walletCheckOf(PHRASE))).toThrow(/doesn't hold/);
    expect(() => checkCustodyAnswer(answer, nonce, "00".repeat(32))).toThrow(/different wallet/);
    expect(() => checkCustodyAnswer({ ...answer, addresses: { ...answer.addresses, evm: other.evm.address } }, nonce, walletCheckOf(PHRASE))).toThrow(/doesn't hold the EVM key/);
    expect(() => checkCustodyAnswer({ ...answer, addresses: { ...answer.addresses, tron: other.tron.address } }, nonce, walletCheckOf(PHRASE))).toThrow(/doesn.t hold the (EVM|Tron) key/);
    expect(() => checkCustodyAnswer({ walletCheck: answer.walletCheck }, nonce, walletCheckOf(PHRASE))).toThrow(/malformed/);
  });
});

describe("the server signs only through the page that approved the payment", () => {
  it("signs nothing outside an approved payment", async () => {
    const page = new FakePage();
    const signer = new RemoteEvmSigner(keys.evm.address, page);
    await expect(signer.signTransaction(transfer(PAYEE, 1n))).rejects.toBeInstanceOf(UserError);
    expect(page.jobs).toHaveLength(0);
  });

  it("gets back the approved transfer, signed by this wallet", async () => {
    const page = new FakePage();
    page.approve(plan);
    const raw = await inScope(() => new RemoteEvmSigner(keys.evm.address, page).signTransaction(transfer(PAYEE, 2n * 10n ** 18n)));
    expect(Transaction.from(raw).from).toBe(keys.evm.address);
  });

  it("passes on the page's refusal of anything outside the approval", async () => {
    const page = new FakePage();
    page.approve(plan);
    await expect(inScope(() => new RemoteEvmSigner(keys.evm.address, page).signTransaction(transfer(getAddress("0x2222222222222222222222222222222222222222"), 1n)))).rejects.toThrow(/someone you didn't approve/);
  });

  it("refuses an answer that signs a different transaction or comes from another key", async () => {
    const page = new FakePage();
    page.approve(plan);
    page.answer = async () => signEvmTransaction(transfer(PAYEE, 1n, 2), keys.evm.privateKey);
    await expect(inScope(() => new RemoteEvmSigner(keys.evm.address, page).signTransaction(transfer(PAYEE, 1n)))).rejects.toThrow(/different transaction/);
    page.answer = undefined;
    page.signWith = other;
    await expect(inScope(() => new RemoteEvmSigner(keys.evm.address, page).signTransaction(transfer(PAYEE, 1n)))).rejects.toThrow(/isn't signed by this wallet/);
  });

  it("signs Textile's control proof and a Tron permit through the page too", async () => {
    const page = new FakePage();
    page.approve(plan);
    const signer = new RemoteEvmSigner(keys.evm.address, page);
    const proof = {
      domain: { name: "Textile Taker Control", version: "1", chainId: 56 },
      types: { TakerControl: [{ name: "taker", type: "address" }, { name: "chainId", type: "uint256" }, { name: "nonce", type: "bytes32" }, { name: "issuedAt", type: "uint256" }] },
      message: { taker: keys.evm.address, chainId: 56, nonce: "0x" + "22".repeat(32), issuedAt: NOW },
    };
    await expect(inScope(() => signer.signTypedData(proof))).resolves.toMatch(/^0x[0-9a-f]{130}$/);
    const permit: TronPermit = {
      domain: { name: "GasFreeController", version: "V1.0.0", chainId: "728126428", verifyingContract: "TFFAMQLZybALaLb4uxHA9RBE7pxhUAjF3U" },
      message: { token: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", serviceProvider: "TLntW9Z59LYY5KEi9cmwk3PKjQga828ird", user: keys.tron.address, receiver: RECEIVER, value: "2500000", maxFee: "1000000", deadline: Math.floor(NOW / 1000) + 300, version: 1, nonce: 9 },
    };
    await expect(inScope(() => signTronPermitRemotely(page, keys.tron.address, permit, 0))).resolves.toMatch(/^0x[0-9a-f]{130}$/);
    page.signWith = other;
    await expect(inScope(() => signTronPermitRemotely(page, keys.tron.address, { ...permit, message: { ...permit.message, nonce: 10, value: "0" } }, 0))).rejects.toThrow(/isn't this wallet's signature/);
  });
});
