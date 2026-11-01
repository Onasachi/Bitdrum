/**
 * Settlement merges a wallet snapshot with the stored payment row (fees only
 * ever rise once completed). Another process sharing the wallet database must
 * not settle the same row between that read and the write, or a stale read
 * could record a lower fee. Each read-merge-write runs under one write lock.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalCodes } from "../src/approvals.js";
import { Store } from "../src/db/index.js";
import { PaymentService } from "../src/payments.js";
import { FakeWallet } from "../src/wallet/fake.js";
import type { WalletPaymentUpdate } from "../src/wallet/types.js";

const SPARK = "sparkrt1pgss9uc9lnepkk4e";
const stores: Store[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function setup() {
  const store = new Store(":memory:");
  stores.push(store);
  const wallet = new FakeWallet({ balanceSats: 100_000, feeSats: 3 });
  const service = new PaymentService({ store, wallet: async () => wallet, approvalMode: "passkey", quoteTtlSecs: 300,
    codes: new ApprovalCodes(600), channels: [], passkey: { approve: async () => {} } });
  service.attachWallet(wallet);
  // Record whether each settlement runs inside an open write transaction.
  const settledInTransaction: boolean[] = [];
  const internals = service as unknown as { settlement: (...args: unknown[]) => unknown };
  const original = internals.settlement.bind(service);
  vi.spyOn(internals, "settlement").mockImplementation((...args: unknown[]) => {
    settledInTransaction.push(store.db.inTransaction);
    return original(...args);
  });
  const pay = async () => service.pay((await service.quote({ destination: SPARK, amount: 1000, currency: "sats" })).quote_id);
  return { store, wallet, service, settledInTransaction, pay };
}

describe("security: settlement is one atomic read-merge-write", () => {
  it("settles a send response inside a write transaction", async () => {
    const t = setup();
    const paid = await t.pay();
    expect(paid.status).toBe("sent");
    expect(t.settledInTransaction).toEqual([true]);
  });

  it("reads and settles a live wallet event inside a write transaction", async () => {
    const t = setup();
    const paid = await t.pay();
    const row = t.store.getPayment(paid.payment_id)!;
    // A payment whose outcome is still open, so the event is applied.
    t.store.updatePayment(row.id, { status: "pending", source_status: "pending" });
    const readInTransaction: boolean[] = [];
    const read = t.store.getPaymentByWalletId.bind(t.store);
    vi.spyOn(t.store, "getPaymentByWalletId").mockImplementation((id) => {
      readInTransaction.push(t.store.db.inTransaction);
      return read(id);
    });
    t.settledInTransaction.length = 0;
    const update: WalletPaymentUpdate = { walletPaymentId: row.wallet_payment_id!, status: "completed", amountSats: 1000, feeSats: 3 };
    for (const listener of (t.wallet as unknown as { listeners: Array<(u: WalletPaymentUpdate) => void> }).listeners) listener(update);
    await vi.waitFor(() => expect(t.store.getPayment(row.id)!.status).toBe("sent"));
    expect(readInTransaction).toEqual([true]);
    expect(t.settledInTransaction).toEqual([true]);
  });

  it("re-reads and settles a reconciled payment inside a write transaction", async () => {
    const t = setup();
    const paid = await t.pay();
    // As if the send outcome had been lost before it was recorded.
    t.store.updatePayment(paid.payment_id, { status: "pending", source_status: "pending" });
    t.settledInTransaction.length = 0;
    await t.service.reconcile(t.wallet);
    expect(t.store.getPayment(paid.payment_id)!.status).toBe("sent");
    expect(t.settledInTransaction).toEqual([true]);
  });
});
