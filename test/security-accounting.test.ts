/** Source-wallet spending and destination delivery are independent accounting facts. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalCodes } from "../src/approvals.js";
import { Store, now } from "../src/db/index.js";
import { PaymentService } from "../src/payments.js";
import { FakeWallet } from "../src/wallet/fake.js";
import type { WalletPaymentUpdate } from "../src/wallet/types.js";

const EVM = "0x52908400098527886E0F7030069857D2E4169EE7";
const stores: Store[] = [];
const directories: string[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) if (store.db.open) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function setup(file = ":memory:") {
  const store = new Store(file);
  stores.push(store);
  const wallet = new FakeWallet({ balanceSats: 100_000, feeSats: 3 });
  let update!: (update: WalletPaymentUpdate) => void;
  wallet.onPaymentUpdate = (listener) => { update = listener; };
  const deps = { store, wallet: async () => wallet, approvalMode: "passkey" as const, quoteTtlSecs: 300,
    codes: new ApprovalCodes(600), channels: [], passkey: { approve: async () => {} }, autoApprove: true };
  const service = new PaymentService(deps);
  service.attachWallet(wallet);
  return { store, wallet, deps, service, update: (event: WalletPaymentUpdate) => update(event) };
}

const quote = (service: PaymentService, amount = 1000) => service.quote({ destination: EVM, chain: "base", asset: "USDC", amount, currency: "sats" });

async function failedPayout(t: ReturnType<typeof setup>, payout: "failed" | "refunded" | "refundNeeded" = "failed") {
  const send = t.wallet.send.bind(t.wallet);
  t.wallet.send = async (...args) => {
    const sent = await send(...args);
    if (payout === "refunded") t.wallet.sats += args[0].amountSats;
    return { ...sent, payout: { status: payout } };
  };
  return t.service.pay((await quote(t.service)).quote_id);
}

describe("security: source debit accounting", () => {
  it("does not recycle a daily allowance after a completed source transfer's payout fails", async () => {
    const t = setup();
    await t.service.setLimits({ currency: "sats", daily: 1003, per_tx: 1000 });
    const paid = await failedPayout(t);
    expect(paid).toMatchObject({ status: "failed" });
    expect(t.wallet.sats).toBe(98_997);
    expect(t.store.getPayment(paid.payment_id)).toMatchObject({ source_status: "completed", payout_status: "failed" });
    expect(t.service.getLimits().spent_last_24h_sats).toBe(1003);
    await expect(quote(t.service)).rejects.toThrow(/daily/i);
    expect(t.wallet.sent).toHaveLength(1);
  });

  it("releases only returned principal after a confirmed refund, keeping network fees spent", async () => {
    const t = setup();
    await t.service.setLimits({ currency: "sats", daily: 1003, per_tx: 1000 });
    const paid = await failedPayout(t, "refunded");
    expect(t.wallet.sats).toBe(99_997);
    expect(t.service.getLimits().spent_last_24h_sats).toBe(3);
    await expect(quote(t.service)).rejects.toThrow(/daily/i);
    await expect(quote(t.service, 997)).resolves.toMatchObject({ amount_sats: 997 });
    // A late provider snapshot cannot erase confirmed refund evidence.
    t.update({ walletPaymentId: t.store.getPayment(paid.payment_id)!.wallet_payment_id!, status: "pending", payout: { status: "failed" } });
    expect(t.store.getPayment(paid.payment_id)).toMatchObject({ status: "failed", source_status: "completed", payout_status: "refunded" });
    expect(t.service.getLimits().spent_last_24h_sats).toBe(3);
  });

  it("keeps funds reserved while a refund is needed, and applies a subsequent refund event", async () => {
    const t = setup();
    const paid = await failedPayout(t, "refundNeeded");
    expect(paid.status).toBe("pending");
    expect(t.service.getLimits().spent_last_24h_sats).toBe(1003);
    t.update({ walletPaymentId: t.store.getPayment(paid.payment_id)!.wallet_payment_id!, status: "completed", payout: { status: "refunded" } });
    expect(t.service.getLimits().spent_last_24h_sats).toBe(3);
  });

  it("does not release a confirmed source debit on a later failed source snapshot", async () => {
    const t = setup();
    const paid = await failedPayout(t);
    t.update({ walletPaymentId: t.store.getPayment(paid.payment_id)!.wallet_payment_id!, status: "failed", payout: { status: "failed" } });
    expect(t.store.getPayment(paid.payment_id)?.source_status).toBe("completed");
    expect(t.service.getLimits().spent_last_24h_sats).toBe(1003);
  });

  it("reconciles a failed payout's refund after a service restart", async () => {
    const t = setup();
    const paid = await failedPayout(t);
    t.store.updatePayment(paid.payment_id, { sent_at: now() - 60 });
    t.wallet.findPayment = async () => ({ walletPaymentId: t.store.getPayment(paid.payment_id)!.wallet_payment_id!, status: "completed", feeSats: 3, payout: { status: "refunded" } });
    const restarted = new PaymentService(t.deps);
    await restarted.status(paid.payment_id);
    expect(t.store.getPayment(paid.payment_id)?.payout_status).toBe("refunded");
    expect(restarted.getLimits().spent_last_24h_sats).toBe(3);
  });

  it("does not let an old absence lookup erase a source debit recorded while it was in flight", async () => {
    const t = setup();
    const q = await quote(t.service);
    t.store.insertPayment({ id: "in-flight", quote_id: q.quote_id, status: "sending", created_at: now() - 1000 });
    t.store.updatePayment("in-flight", { source_status: "pending", sent_at: now() - 1000, fee_sats: 3 });
    let resolve!: () => void;
    const wait = new Promise<undefined>((done) => { resolve = () => done(undefined); });
    t.wallet.findPayment = async () => wait;
    const reconciliation = t.service.reconcile(t.wallet);
    // The original send returns after the lookup has already taken its snapshot.
    t.store.updatePayment("in-flight", { wallet_payment_id: "confirmed-source", source_status: "completed", status: "failed", payout_status: "failed" });
    resolve();
    await reconciliation;
    expect(t.store.getPayment("in-flight")?.source_status).toBe("completed");
    expect(t.service.getLimits().spent_last_24h_sats).toBe(1003);
  });

  it("releases a source transfer that authoritatively failed before debiting the wallet", async () => {
    const t = setup();
    t.wallet.send = async () => ({ walletPaymentId: "never-debited", status: "failed", feeSats: 0 });
    const paid = await t.service.pay((await quote(t.service)).quote_id);
    expect(paid.status).toBe("failed");
    expect(t.wallet.sats).toBe(100_000);
    expect(t.service.getLimits().spent_last_24h_sats).toBe(0);
  });

  it("migrates old failed payouts conservatively and preserves accounting across another restart", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-accounting-"));
    directories.push(directory);
    const file = path.join(directory, "wallet.sqlite");
    const t = setup(file);
    for (const [id, payout, submitted] of [["debit", "failed", true], ["refund", "refunded", true], ["presend", null, false]] as const) {
      const q = await quote(t.service);
      t.store.insertPayment({ id, quote_id: q.quote_id, status: "failed", created_at: now() });
      t.store.updatePayment(id, { payout_status: payout, fee_sats: 3, sent_at: submitted ? now() : null });
    }
    t.store.close();
    const legacy = new Database(file);
    legacy.exec("ALTER TABLE payments DROP COLUMN source_status");
    legacy.close();
    const migrated = new Store(file);
    stores.push(migrated);
    expect(migrated.getPayment("debit")?.source_status).toBe("completed");
    expect(migrated.getPayment("presend")?.source_status).toBeNull();
    expect(migrated.spentSince(now() - 86_400)).toBe(1006);
    migrated.close();
    const reopened = new Store(file);
    stores.push(reopened);
    expect(reopened.spentSince(now() - 86_400)).toBe(1006);
  });
});
