import { describe, expect, it } from "vitest";
import { deriveWalletKeys } from "../src/signer/keys.js";
import { tronPayoutSignPlan } from "../src/signer/plans.js";
import { signingScope, type PageSigner, type SignJob } from "../src/signer/remote.js";
import { signTronPermit, type TronPermit } from "../src/signer/sign.js";
import { PlanLedger } from "../src/signer/verify.js";
import { RemoteGasFreeAccount, type ReadOnlyGasFree } from "../src/wallet/tron-remote.js";

const keys = deriveWalletKeys("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about");
const USDT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const RECEIVER = "TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH";
const CONFIG = { chainId: 728126428, serviceProvider: "TLntW9Z59LYY5KEi9cmwk3PKjQga828ird", verifyingContract: "TFFAMQLZybALaLb4uxHA9RBE7pxhUAjF3U" };
const NOW_SECS = 1_795_000_000;

/** GasFree's side, keyless: the account's nonce, the fee, and what was submitted. */
function readOnly(fee = 1_000_000n) {
  const submitted: Array<Record<string, unknown>> = [];
  const ro: ReadOnlyGasFree = {
    getAddress: async () => "TGasFreeAddressxxxxxxxxxxxxxxxxxxxx",
    getTokenBalance: async () => 10_000_000n,
    _getGasfreeAccount: async () => ({ nonce: 7, active: true }),
    _quoteTransferWithAccount: async () => ({ fee }),
    _sendRequestToGasfreeProvider: async (_m, _p, body) => {
      submitted.push(body as Record<string, unknown>);
      return { json: async () => ({ code: 200, data: { id: "gasfree-trace-1", estimatedTransferFee: "1000000", estimatedActivateFee: 0 } }) };
    },
  };
  return { ro, submitted };
}

/** The owner's page: it holds the Tron key and the approved plan, checks the permit, and signs. */
function page(plan: ReturnType<typeof tronPayoutSignPlan>) {
  const ledger = new PlanLedger(plan, { evm: keys.evm.address, tron: keys.tron.address }, "mainnet", () => NOW_SECS * 1000);
  const jobs: SignJob[] = [];
  const signer: PageSigner = {
    sign: async (_g, job) => {
      jobs.push(job);
      if (job.kind !== "tron") throw new Error("Tron only");
      ledger.checkTronPermit({ opId: String(job.permit.message.nonce), permit: job.permit, use: job.use });
      return signTronPermit(job.permit, keys.tron.privateKey);
    },
  };
  return { signer, jobs };
}

const plan = tronPayoutSignPlan("pay_t", { recipient: RECEIVER, amount: 2.5, maxFee: 1 }, NOW_SECS * 1000);
const scoped = <T>(work: () => Promise<T>) => signingScope.run({ planId: "pay_t", group: "g" }, work);

describe("Tron USDT through GasFree, signed on the owner's page", () => {
  it("builds WDK's permit, has the page sign it, and submits that signature", async () => {
    const { ro, submitted } = readOnly();
    const p = page(plan);
    const account = new RemoteGasFreeAccount(ro, keys.tron.address, CONFIG, p.signer, () => NOW_SECS);
    const res = await scoped(() => account.transfer({ token: USDT, recipient: RECEIVER, amount: 2_500_000n }, { transferMaxFee: 1_000_000n }));
    expect(res).toEqual({ hash: "gasfree-trace-1", fee: 1_000_000n });
    const permit = (p.jobs[0] as { permit: TronPermit }).permit;
    expect(permit.message).toEqual({ token: USDT, serviceProvider: CONFIG.serviceProvider, user: keys.tron.address, receiver: RECEIVER, value: "2500000", maxFee: "1000000", deadline: NOW_SECS + 300, version: 1, nonce: 7 });
    expect(submitted[0]).toEqual({ ...permit.message, sig: (await signTronPermit(permit, keys.tron.privateKey)).slice(2) });
    expect(await account._ownerAccount.getAddress()).toBe(keys.tron.address);
  });

  it("signs nothing when GasFree's fee rose above the approved one", async () => {
    const { ro, submitted } = readOnly(1_500_000n);
    const p = page(plan);
    const account = new RemoteGasFreeAccount(ro, keys.tron.address, CONFIG, p.signer, () => NOW_SECS);
    await expect(scoped(() => account.transfer({ token: USDT, recipient: RECEIVER, amount: 2_500_000n }, { transferMaxFee: 1_000_000n }))).rejects.toThrow(/exceeds the transfer max fee/);
    expect(p.jobs).toHaveLength(0);
    expect(submitted).toHaveLength(0);
  });

  it("is refused by the page above the approved amount, and outside an approval", async () => {
    const { ro, submitted } = readOnly();
    const p = page(plan);
    const account = new RemoteGasFreeAccount(ro, keys.tron.address, CONFIG, p.signer, () => NOW_SECS);
    await expect(scoped(() => account.transfer({ token: USDT, recipient: RECEIVER, amount: 2_500_001n }, { transferMaxFee: 1_000_000n }))).rejects.toThrow(/more than you approved/);
    await expect(account.transfer({ token: USDT, recipient: RECEIVER, amount: 1n }, { transferMaxFee: 1_000_000n })).rejects.toThrow(/signs only in your browser/);
    expect(submitted).toHaveLength(0);
  });
});
