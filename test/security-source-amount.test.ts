/** Exact Breez response shapes; synthetic source transfers only, no SDK connection. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalCodes } from "../src/approvals.js";
import { Store, now } from "../src/db/index.js";
import { PaymentService } from "../src/payments.js";
import { BreezWallet } from "../src/wallet/breez.js";
import type { Payment } from "breez-types";

const ADDRESS = "0x52908400098527886E0F7030069857D2E4169EE7";
const stores: Store[] = [];
const directories: string[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) if (store.db.open) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function setup(file = ":memory:", opts: { transferFeeSats?: number; pendingPrincipalOnly?: boolean } = {}) {
  const store = new Store(file);
  stores.push(store);
  let sourceDebited = 0;
  let outcome = "completed";
  const payments = new Map<string, Payment>();
  const route = { chain: "base", asset: "USDC", provider: "orchestra", decimals: 6, acceptedAssets: [{ asset: { type: "bitcoin" } }] };
  const sdk = {
    parse: async () => ({ type: "crossChainAddress", address: ADDRESS, addressFamily: "evm" }),
    getCrossChainRoutes: async () => [route],
    listFiatRates: async () => ({ rates: [{ coin: "USD", value: 100_000 }] }),
    getInfo: async () => ({ balanceSats: 100_000 - sourceDebited, tokenBalances: new Map() }),
    getUserSettings: async () => ({}),
    prepareSendPayment: async () => ({ amount: 1000n, feePolicy: "feesExcluded", paymentMethod: {
      type: "crossChainAddress", amountIn: 1100n, sourceTransferFeeSats: opts.transferFeeSats ?? 0, estimatedOut: 1_000_000n,
      serviceFeeAmount: 100_000n, serviceFeeAsset: "USDC", serviceFeeAssetDecimals: 6,
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    } }),
    sendPayment: async ({ idempotencyKey }: { idempotencyKey: string }) => {
      if (!payments.has(idempotencyKey)) {
        sourceDebited += 1100 + (opts.transferFeeSats ?? 0);
        // Pending SDK snapshots can carry only the recipient principal and zero fees.
        payments.set(idempotencyKey, { id: idempotencyKey, paymentType: "send",
          status: opts.pendingPrincipalOnly ? "pending" : "completed", amount: opts.pendingPrincipalOnly ? 1000n : 1100n,
          fees: 0n, timestamp: now(), method: "spark", details: { type: "spark", conversionInfo: {
            type: "orchestra", status: opts.pendingPrincipalOnly ? "pending" : outcome,
          } } } as Payment);
      }
      return { payment: payments.get(idempotencyKey)! };
    },
    getPayment: async ({ paymentId }: { paymentId: string }) => ({ payment: payments.get(paymentId)! }),
  };
  const wallet = Reflect.construct(BreezWallet, [sdk, "mainnet"]) as BreezWallet;
  const deps = { store, wallet: async () => wallet, approvalMode: "passkey" as const, quoteTtlSecs: 300,
    codes: new ApprovalCodes(600), channels: [], passkey: { approve: async () => {} } };
  const service = new PaymentService(deps);
  service.attachWallet(wallet);
  const quote = () => service.quote({ destination: ADDRESS, chain: "base", asset: "USDC", amount: 1000, currency: "sats" });
  const emit = (payment: Payment) => {
    (wallet as unknown as { handleEvent(event: { type: string; payment: Payment }): void }).handleEvent({ type: "paymentMetadataUpdated", payment });
  };
  return { store, wallet, service, deps, quote, payments, emit, debited: () => sourceDebited, failPayout: () => { outcome = "failed"; } };
}

describe("security: cross-chain source principal", () => {
  it("counts provider fee principal after a source transfer reports zero transfer fees", async () => {
    const t = setup();
    await t.service.setLimits({ per_tx: 1000, daily: 2100, currency: "sats" });
    const paid = await t.service.pay((await t.quote()).quote_id);
    expect(paid).toMatchObject({ status: "sent", fee_sats: 100 });
    expect(t.debited()).toBe(1100);
    expect(t.service.getLimits().spent_last_24h_sats).toBe(1100);
    expect(t.store.getPayment(paid.payment_id)?.source_amount_sats).toBe(1100);
    await expect(t.quote()).rejects.toThrow(/daily/i);
  });

  it("keeps reserved provider and transfer fees while a pending source snapshot reports only principal and zero fees", async () => {
    const t = setup(":memory:", { transferFeeSats: 5, pendingPrincipalOnly: true });
    // Room for exactly one 1,105-sat payout, not two.
    await t.service.setLimits({ per_tx: 1000, daily: 2209, currency: "sats" });
    const first = await t.service.pay((await t.quote()).quote_id);
    expect(first.status).toBe("pending");
    expect(t.store.spentSince(0)).toBe(1105);
    await expect(t.quote()).rejects.toThrow(/daily/i);
    expect(t.debited()).toBe(1105);
  });

  it("keeps the entire source debit when delivery fails and later source snapshots omit or shrink the amount", async () => {
    const t = setup();
    t.failPayout();
    const paid = await t.service.pay((await t.quote()).quote_id);
    expect(paid).toMatchObject({ status: "failed", fee_sats: 100 });
    const source = t.payments.get(paid.payment_id)!;
    t.emit({ ...source, amount: 1000n });
    expect(t.service.getLimits().spent_last_24h_sats).toBe(1100);
    const omitted = { ...source } as Partial<Payment>;
    delete omitted.amount;
    t.emit(omitted as Payment);
    expect(t.service.getLimits().spent_last_24h_sats).toBe(1100);
    expect(t.store.getPayment(paid.payment_id)?.source_amount_sats).toBe(1100);
  });

  it("retains provider costs after a refund and does not downgrade completed delivery on a stale event", async () => {
    const t = setup();
    t.failPayout();
    const paid = await t.service.pay((await t.quote()).quote_id);
    const source = t.payments.get(paid.payment_id)!;
    t.emit({ ...source, details: { type: "spark", conversionInfo: { type: "orchestra", status: "refunded" } } } as Payment);
    expect(t.service.getLimits().spent_last_24h_sats).toBe(100);
    const delivered = setup();
    const sent = await delivered.service.pay((await delivered.quote()).quote_id);
    delivered.emit({ ...delivered.payments.get(sent.payment_id)!, status: "failed", amount: 1000n });
    expect(delivered.store.getPayment(sent.payment_id)?.status).toBe("sent");
    expect(delivered.service.getLimits().spent_last_24h_sats).toBe(1100);
  });

  it("reconstructs a completed source's amount through reconciliation after a restart", async () => {
    const t = setup();
    const paid = await t.service.pay((await t.quote()).quote_id);
    t.store.updatePayment(paid.payment_id, { source_amount_sats: null, fee_sats: 110, sent_at: now() - 60 });
    const restarted = new PaymentService(t.deps);
    await restarted.status(paid.payment_id);
    expect(t.store.getPayment(paid.payment_id)).toMatchObject({ source_amount_sats: 1100, status: "sent", fee_sats: 100 });
    expect(restarted.getLimits().spent_last_24h_sats).toBe(1100);
  });

  it("migrates old submitted cross-chain rows conservatively until the wallet can reconcile them", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-source-amount-"));
    directories.push(directory);
    const file = path.join(directory, "wallet.sqlite");
    const t = setup(file);
    const paid = await t.service.pay((await t.quote()).quote_id);
    t.store.updatePayment(paid.payment_id, { fee_sats: 0 });
    t.store.close();
    const legacy = new Database(file);
    legacy.exec("ALTER TABLE payments DROP COLUMN source_amount_sats");
    legacy.close();
    const migrated = new Store(file);
    stores.push(migrated);
    expect(migrated.spentSince(now() - 86_400)).toBe(1110);
    const restarted = new PaymentService({ ...t.deps, store: migrated });
    await restarted.reconcile(t.wallet);
    expect(migrated.spentSince(now() - 86_400)).toBe(1100);
  });
});
