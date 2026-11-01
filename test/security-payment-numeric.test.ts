/** Malformed provider values must not relax spending policy or reach a send. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalCodes } from "../src/approvals.js";
import { Store } from "../src/db/index.js";
import { PaymentService } from "../src/payments.js";
import { evaluatePayment } from "../src/policy.js";
import { FakeWallet } from "../src/wallet/fake.js";

const SPARK = "sparkrt1pgss9uc9lnepkk4e";
const stores: Store[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function setup() {
  const store = new Store(":memory:");
  stores.push(store);
  const wallet = new FakeWallet({ balanceSats: 100_000, btcUsdRate: 100_000, feeSats: 3 });
  const approve = vi.fn(async () => {});
  const service = new PaymentService({ store, wallet: async () => wallet, approvalMode: "passkey", quoteTtlSecs: 300,
    codes: new ApprovalCodes(600), channels: [], passkey: { approve } });
  return { store, wallet, approve, service };
}

describe("security: malformed payment numbers", () => {
  it.each([-100_000, 0, NaN, Infinity])("does not turn an invalid FX rate (%s) into an unapproved limit increase", async (rate) => {
    const t = setup();
    t.store.setLimits({ per_tx_sats: 100, daily_sats: 100, require_confirm_above_sats: 0 });
    const revision = t.store.limitsRevision();
    t.wallet.rate = rate;
    await expect(t.service.setLimits({ per_tx: 1, daily: 1, require_confirm_above: 1, currency: "usd" })).rejects.toThrow();
    expect(t.store.getLimits()).toEqual({ per_tx_sats: 100, daily_sats: 100, require_confirm_above_sats: 0 });
    expect(t.store.limitsRevision()).toBe(revision);
    expect(t.approve).not.toHaveBeenCalled();
  });

  it.each([-100_000, 0, NaN, Infinity])("rejects invalid FX (%s) before preparing a dollar payment or funding invoice", async (rate) => {
    const t = setup();
    t.wallet.rate = rate;
    const prepare = vi.spyOn(t.wallet, "prepareSend");
    const receive = vi.spyOn(t.wallet, "receive");
    await expect(t.service.quote({ destination: SPARK, amount: 1, currency: "usd" })).rejects.toThrow();
    await expect(t.service.fund("lightning", undefined, 1)).rejects.toThrow();
    expect(prepare).not.toHaveBeenCalled();
    expect(receive).not.toHaveBeenCalled();
  });

  it("does not submit an approved payment when stable-balance conversion has an invalid rate", async () => {
    const t = setup();
    const quote = await t.service.quote({ destination: SPARK, amount: 1000, currency: "sats" });
    t.wallet.stableActive = true;
    t.wallet.stableUsd = 10;
    t.wallet.rate = NaN;
    const paid = await t.service.pay(quote.quote_id);
    expect(paid.status).toBe("failed");
    expect(t.wallet.sent).toHaveLength(0);
    expect(t.store.spentSince(0)).toBe(0);
  });

  it("refuses malformed provider fees instead of allowing them to offset the daily charge", async () => {
    const t = setup();
    t.store.setLimits({ per_tx_sats: 1000, daily_sats: 1000, require_confirm_above_sats: 0 });
    t.wallet.feeSats = -1000;
    await expect(t.service.quote({ destination: SPARK, amount: 1000, currency: "sats" })).rejects.toThrow(/policy/i);
    expect(t.wallet.sent).toHaveLength(0);
  });

  it("blocks a newly malformed fee before an already approved payment can be submitted", async () => {
    const t = setup();
    const quote = await t.service.quote({ destination: SPARK, amount: 1000, currency: "sats" });
    t.wallet.feeSats = -1000;
    const paid = await t.service.pay(quote.quote_id);
    expect(paid.status).toBe("failed");
    expect(t.wallet.sent).toHaveLength(0);
    expect(t.store.spentSince(0)).toBe(0);
  });

  it("refuses invalid persisted limits without changing policy or its revision", () => {
    const t = setup();
    const original = t.store.getLimits();
    const revision = t.store.limitsRevision();
    const invalid = [
      { ...original, per_tx_sats: -1 },
      { ...original, daily_sats: NaN },
      { ...original, require_confirm_above_sats: Infinity },
      { ...original, daily_sats: 10_000_001 },
      { ...original, daily_sats: 1 },
      { ...original, require_confirm_above_sats: original.per_tx_sats + 1 },
    ];
    for (const limits of invalid) expect(() => t.store.setLimits(limits)).toThrow(RangeError);
    expect(t.store.getLimits()).toEqual(original);
    expect(t.store.limitsRevision()).toBe(revision);
  });

  it.each([
    ["a negative daily limit", "daily_sats", -5],
    ["a negative per-payment limit", "per_tx_sats", -1],
    ["a non-numeric daily limit", "daily_sats", "abc"],
  ])("reads %s already in the database as 0, not the looser default", async (_label, column, value) => {
    const t = setup();
    // Written before rates and limits were validated on the way in.
    t.store.db.prepare(`UPDATE limits SET ${column} = ? WHERE id = 1`).run(value);
    expect(t.store.getLimits()[column as "daily_sats" | "per_tx_sats"]).toBe(0);
    await expect(t.service.quote({ destination: SPARK, amount: 1000, currency: "sats" })).rejects.toThrow(/policy/i);
    expect(t.wallet.sent).toHaveLength(0);
    // Restoring working limits from there is a loosening: the human approves it.
    await t.service.setLimits({ per_tx: 1000, daily: 5000, currency: "sats" });
    expect(t.approve).toHaveBeenCalledTimes(1);
    expect(t.store.getLimits()).toMatchObject({ per_tx_sats: 1000, daily_sats: 5000 });
  });

  it("fails closed when a numeric policy input would make comparisons or daily totals unreliable", () => {
    const base = { amountSats: 1000, feeSats: 3, spentLast24h: 0, isApprovedPayee: true,
      limits: { per_tx_sats: 1000, daily_sats: 1003, require_confirm_above_sats: 1000 } };
    const invalid = [
      { amountSats: NaN }, { amountSats: 0 }, { amountSats: 0.5 }, { feeSats: -1000 }, { feeSats: NaN },
      { spentLast24h: -1000 }, { spentLast24h: Infinity }, { spentLast24h: Number.MAX_SAFE_INTEGER },
      { limits: { ...base.limits, daily_sats: NaN } },
      { limits: { ...base.limits, require_confirm_above_sats: Infinity } },
    ];
    expect(evaluatePayment(base)).toMatchObject({ allowed: true, needsConfirmation: false });
    for (const fields of invalid) expect(evaluatePayment({ ...base, ...fields })).toMatchObject({ allowed: false });
  });

  it("keeps a recovered completed debit's fee when the original send returns a stale snapshot", async () => {
    const t = setup();
    t.store.setLimits({ per_tx_sats: 1000, daily_sats: 1005, require_confirm_above_sats: 0 });
    t.service.attachWallet(t.wallet);
    let release!: () => void;
    let began!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { began = resolve; });
    const send = t.wallet.send.bind(t.wallet);
    t.wallet.send = async (...args) => {
      const actual = await send(...args);
      began();
      await gate;
      return { ...actual, status: "pending", feeSats: 0 };
    };
    const quote = await t.service.quote({ destination: SPARK, amount: 1000, currency: "sats" });
    const paying = t.service.pay(quote.quote_id);
    try {
      await started;
      // Another session recovers the committed wallet result while the
      // original network request is still delivering an older snapshot.
      await t.service.reconcile(t.wallet);
      expect(t.store.spentSince(0)).toBe(1003);
      expect(t.wallet.sats).toBe(98_997);
    } finally {
      release();
    }
    const paid = await paying;
    expect(paid).toMatchObject({ status: "sent", fee_sats: 3 });
    expect(t.store.spentSince(0)).toBe(1003);
    await expect(t.service.quote({ destination: SPARK, amount: 1, currency: "sats" })).rejects.toThrow(/daily limit/i);
  });

  it("still replaces an initial pending fee reservation with the first completed wallet fee", async () => {
    const t = setup();
    t.wallet.feeSats = 8;
    const send = t.wallet.send.bind(t.wallet);
    t.wallet.send = async (prepared, idempotencyKey) => ({
      ...await send({ ...prepared, feeSats: 3 }, idempotencyKey), status: "pending", feeSats: 8,
    });
    const paid = await t.service.pay((await t.service.quote({ destination: SPARK, amount: 1000, currency: "sats" })).quote_id);
    expect(t.store.spentSince(0)).toBe(1008);
    expect(t.wallet.sats).toBe(98_997);
    await t.service.reconcile(t.wallet);
    expect(t.store.getPayment(paid.payment_id)).toMatchObject({ status: "sent", fee_sats: 3 });
    expect(t.store.spentSince(0)).toBe(1003);
  });

  it("keeps the reserved fee when pending SDK metadata reports only a total transfer amount and zero fees", async () => {
    const t = setup();
    t.store.setLimits({ per_tx_sats: 1000, daily_sats: 1005, require_confirm_above_sats: 0 });
    const send = t.wallet.send.bind(t.wallet);
    t.wallet.send = async (...args) => {
      const actual = await send(...args);
      // Breez can expose the underlying transfer before its request metadata:
      // pending, total transfer value as amount, and fees defaulting to zero.
      return { ...actual, status: "pending", amountSats: actual.amountSats! + actual.feeSats, feeSats: 0 };
    };
    const paid = await t.service.pay((await t.service.quote({ destination: SPARK, amount: 1000, currency: "sats" })).quote_id);
    expect(paid.status).toBe("pending");
    expect(t.wallet.sats).toBe(98_997);
    expect(t.store.spentSince(0)).toBe(1003);
    await expect(t.service.quote({ destination: SPARK, amount: 1, currency: "sats" })).rejects.toThrow(/daily limit/i);
    // The actual completed SDK record supplies the principal and fee.
    await t.service.reconcile(t.wallet);
    expect(t.store.getPayment(paid.payment_id)).toMatchObject({ status: "sent", fee_sats: 3 });
    expect(t.store.spentSince(0)).toBe(1003);
  });
});
