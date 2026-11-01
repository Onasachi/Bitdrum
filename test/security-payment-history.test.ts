/** Distinct Lightning attempts can share an invoice hash; only identity proves a negative outcome. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Payment } from "breez-types";
import { ApprovalCodes } from "../src/approvals.js";
import { Store, now } from "../src/db/index.js";
import { PaymentService } from "../src/payments.js";
import { BreezWallet } from "../src/wallet/breez.js";

const HASH = "11".repeat(32);
const INVOICE = "lnbc10u1qqqqqq";
const stores: Store[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function payment(id: string, status: Payment["status"]): Payment {
  return {
    id, paymentType: "send", status, amount: 1000n, fees: status === "failed" ? 0n : 3n,
    timestamp: now() - 20, method: "lightning",
    details: { type: "lightning", invoice: INVOICE, destinationPubkey: "synthetic-key", htlcDetails: { paymentHash: HASH } },
  } as Payment;
}

function history(pages: Payment[][]) {
  const listPayments = vi.fn(async ({ offset }: { offset: number }) => ({ payments: pages[Math.floor(offset / 500)] ?? [] }));
  const getPayment = vi.fn(async () => { throw new Error("current payment record unavailable"); });
  const wallet = Reflect.construct(BreezWallet, [{ getPayment, listPayments }, "mainnet"]) as BreezWallet;
  return { wallet, listPayments };
}

describe("security: recovery from invoice attempt history", () => {
  it.each(["failed", "pending"] as const)("does not treat an older %s attempt as the current send's outcome", async (status) => {
    const t = history([[payment("older-attempt", status)]]);
    await expect(t.wallet.findPayment({ idempotencyKey: "current-attempt", paymentHash: HASH, since: now() - 900 }))
      .rejects.toThrow(/could not confirm/);
  });

  it("can recover an exact recorded SDK id's authoritative failure from history", async () => {
    const t = history([[payment("older-attempt", "completed"), payment("current-sdk-id", "failed")]]);
    expect(await t.wallet.findPayment({ idempotencyKey: "application-id", walletPaymentId: "current-sdk-id", paymentHash: HASH }))
      .toMatchObject({ walletPaymentId: "current-sdk-id", status: "failed" });
  });

  it("does not replace a recorded SDK id with another attempt's completed hash", async () => {
    const t = history([[payment("different-sdk-id", "completed")]]);
    await expect(t.wallet.findPayment({ idempotencyKey: "application-id", walletPaymentId: "current-sdk-id", paymentHash: HASH }))
      .rejects.toThrow(/could not confirm/);
  });

  it("can recover an exact caller id's pending outcome from history", async () => {
    const t = history([[payment("current-attempt", "pending")]]);
    expect(await t.wallet.findPayment({ idempotencyKey: "current-attempt", paymentHash: HASH }))
      .toMatchObject({ walletPaymentId: "current-attempt", status: "pending" });
  });

  it("finds completed positive proof after unrelated attempts, including across pages", async () => {
    const firstPage = Array.from({ length: 500 }, (_, i) => payment(`older-${i}`, i % 2 ? "pending" : "failed"));
    const t = history([firstPage, [payment("paid-invoice", "completed")]]);
    expect(await t.wallet.findPayment({ idempotencyKey: "current-attempt", paymentHash: HASH }))
      .toMatchObject({ walletPaymentId: "paid-invoice", status: "completed" });
    expect(t.listPayments.mock.calls.map(([request]) => request.offset)).toEqual([0, 500]);
    expect(t.listPayments).toHaveBeenCalledWith(expect.objectContaining({ typeFilter: ["send"], assetFilter: { type: "bitcoin" } }));
  });

  it.each(["failed", "pending"] as const)("keeps a lost source debit reserved when only an earlier %s attempt is visible", async (oldStatus) => {
    const store = new Store(":memory:");
    stores.push(store);
    let debited = 0;
    const keys = new Set<string>();
    const invoice = { type: "bolt11Invoice", amountMsat: 1_000_000, timestamp: now(), expiry: 3600, paymentHash: HASH };
    const sdk = {
      parse: async () => invoice,
      listFiatRates: async () => ({ rates: [{ coin: "USD", value: 100_000 }] }),
      getInfo: async () => ({ balanceSats: 100_000 - debited, tokenBalances: new Map() }),
      getUserSettings: async () => ({}),
      prepareSendPayment: async () => ({ amount: 1000n, feePolicy: "feesExcluded", paymentMethod: {
        type: "bolt11Invoice", invoiceDetails: invoice, lightningFeeSats: 3,
      } }),
      sendPayment: async ({ idempotencyKey }: { idempotencyKey: string }) => {
        if (!keys.has(idempotencyKey)) { keys.add(idempotencyKey); debited += 1003; }
        throw new Error("send acknowledgement lost");
      },
      getPayment: async () => { throw new Error("current record unavailable"); },
      listPayments: async () => ({ payments: [payment("older-attempt", oldStatus)] }),
    };
    const wallet = Reflect.construct(BreezWallet, [sdk, "mainnet"]) as BreezWallet;
    const service = new PaymentService({ store, wallet: async () => wallet, approvalMode: "passkey", quoteTtlSecs: 300,
      codes: new ApprovalCodes(600), channels: [], passkey: { approve: async () => {} } });
    await service.setLimits({ per_tx: 1000, daily: 1003, currency: "sats" });
    const paid = await service.pay((await service.quote({ destination: INVOICE, amount: 1000, currency: "sats" })).quote_id);
    expect(paid.status).toBe("sending");
    expect(debited).toBe(1003);
    expect(store.getPayment(paid.payment_id)?.wallet_payment_id).toBeNull();
    expect(service.getLimits().spent_last_24h_sats).toBe(1003);
    await expect(service.quote({ destination: INVOICE, amount: 1000, currency: "sats" })).rejects.toThrow(/daily limit/);
  });
});
