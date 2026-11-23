/**
 * Security regressions. No real SDK connection, keys or transfers are used.
 */
import dns from "node:dns/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalCodes } from "../src/approvals.js";
import { Store, now } from "../src/db/index.js";
import { PaymentService } from "../src/payments.js";
import { assertPublicHost, guardFetch } from "../src/net.js";
import { BreezWallet } from "../src/wallet/breez.js";
import { FakeWallet } from "../src/wallet/fake.js";
import type { Prompt } from "../src/passkey/bridge.js";

const SPARK = "sparkrt1pgss9uc9lnepkk4e";
const TOKEN = "synthetic-token-with-a-distinct-unit";
const stores: Store[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); vi.restoreAllMocks(); });

function service(wallet: BreezWallet | FakeWallet, approve: (prompt: Prompt) => Promise<void> = async () => {}) {
  const store = new Store(":memory:");
  stores.push(store);
  const deps = { store, wallet: async () => wallet, approvalMode: "passkey" as const,
    quoteTtlSecs: 300, codes: new ApprovalCodes(600), channels: [], passkey: { approve } };
  return { store, deps, service: new PaymentService(deps) };
}

describe("security audit: payment adapter and reconciliation", () => {
  it("uses the recorded wallet payment id to reconcile an asynchronous payment", async () => {
    const getPayment = vi.fn(async ({ paymentId }: { paymentId: string }) => {
      if (paymentId !== "sdk-id") throw new Error("not found");
      return { payment: { id: "sdk-id", status: "completed", fees: 3n } };
    });
    const wallet = Reflect.construct(BreezWallet, [{ getPayment }, "mainnet"]) as BreezWallet;
    expect(await wallet.findPayment({ idempotencyKey: "application-id", walletPaymentId: "sdk-id" })).toMatchObject({ walletPaymentId: "sdk-id", status: "completed" });
  });

  it("keeps known pending payments reserved if the SDK temporarily returns no record", async () => {
    const wallet = new FakeWallet();
    const send = wallet.send.bind(wallet);
    wallet.send = async (...args) => ({ ...await send(...args), status: "pending" });
    const t = service(wallet);
    const q = await t.service.quote({ destination: SPARK, amount: 1000, currency: "sats" });
    const paid = await t.service.pay(q.quote_id);
    t.store.db.prepare("UPDATE payments SET sent_at = ? WHERE id = ?").run(now() - 3600, paid.payment_id);
    wallet.findPayment = async () => undefined;
    await t.service.reconcile(wallet);
    expect(t.store.getPayment(paid.payment_id)?.status).toBe("pending");
    expect(t.service.getLimits().spent_last_24h_sats).toBe(1003);
  });

  it("continues reconciling other payments when one lookup is unavailable", async () => {
    const wallet = new FakeWallet();
    const send = wallet.send.bind(wallet);
    wallet.send = async (...args) => ({ ...await send(...args), status: "pending" });
    const t = service(wallet);
    const pay = async () => t.service.pay((await t.service.quote({ destination: SPARK, amount: 1000, currency: "sats" })).quote_id);
    const first = await pay();
    const second = await pay();
    const lookup = wallet.findPayment.bind(wallet);
    wallet.findPayment = async (ref) => {
      if (ref.idempotencyKey === first.payment_id) throw new Error("temporarily unavailable");
      return lookup(ref);
    };
    await t.service.reconcile(wallet);
    expect(t.store.getPayment(first.payment_id)?.status).toBe("pending");
    expect(t.store.getPayment(second.payment_id)?.status).toBe("sent");
  });

  it("does not retry a failed send after emergency limits are tightened", async () => {
    const wallet = new FakeWallet();
    const t = service(wallet);
    const q = await t.service.quote({ destination: SPARK, amount: 1000, currency: "sats" });
    let attempts = 0;
    wallet.send = async () => {
      attempts++;
      await t.service.setLimits({ per_tx: 0, daily: 0, currency: "sats" });
      throw new Error("connection reset before sending");
    };
    expect(await t.service.pay(q.quote_id)).toMatchObject({ status: "failed" });
    expect(attempts).toBe(1);
    expect(wallet.sent).toHaveLength(0);
  });

  it("reserves final fees atomically across concurrent payments", async () => {
    const wallet = new FakeWallet({ balanceSats: 300_000, feeSats: 3 });
    const t = service(wallet);
    await t.service.setLimits({ per_tx: 1000, daily: 2011, currency: "sats" });
    const q1 = await t.service.quote({ destination: SPARK, amount: 1000, currency: "sats" });
    const q2 = await t.service.quote({ destination: SPARK, amount: 1000, currency: "sats" });
    wallet.feeSats = 8;
    const results = await Promise.all([t.service.pay(q1.quote_id), t.service.pay(q2.quote_id)]);
    expect(results.filter((r) => r.status === "sent")).toHaveLength(1);
    expect(wallet.sent).toHaveLength(1);
    expect(t.service.getLimits().spent_last_24h_sats).toBe(1008);
  });

  it("rechecks auto-approve eligibility after network preparation", async () => {
    const wallet = new FakeWallet();
    const t = service(wallet);
    await t.service.addPayee("Recipient", SPARK);
    await t.service.setLimits({ require_confirm_above: 1000, currency: "sats" });
    const q = await t.service.quote({ payee: "Recipient", amount: 1000, currency: "sats" });
    const prepare = wallet.prepareSend.bind(wallet);
    wallet.prepareSend = async (...args) => {
      await t.service.setLimits({ require_confirm_above: 0, currency: "sats" });
      return prepare(...args);
    };
    expect(await t.service.pay(q.quote_id)).toMatchObject({ status: "failed", error: expect.stringContaining("now needs human approval") });
    expect(wallet.sent).toHaveLength(0);
  });

  it("rejects Spark token invoices before quoting, prompting or sending", async () => {
    // Breez documents that a Spark invoice supplies its token identifier and
    // amount to prepareSendPayment. This SDK mock models that documented API;
    // the production adapter and payment service run unchanged.
    const movements: Array<{ token: string; units: bigint }> = [];
    const prepareResponse = { amount: 1000n, tokenIdentifier: TOKEN, feePolicy: "feesExcluded",
      paymentMethod: { type: "sparkInvoice", sparkInvoiceDetails: { invoice: SPARK, identityPublicKey: "synthetic", network: "bitcoin", amount: 1000n, tokenIdentifier: TOKEN }, fee: 0n, tokenIdentifier: TOKEN } };
    const sdk = {
      parse: async () => ({ type: "sparkInvoice", invoice: SPARK, identityPublicKey: "synthetic", network: "bitcoin", amount: 1000n, tokenIdentifier: TOKEN }),
      prepareSendPayment: vi.fn(async () => prepareResponse),
      listFiatRates: async () => ({ rates: [{ coin: "USD", value: 100_000 }] }),
      getInfo: async () => ({ balanceSats: 300_000, tokenBalances: new Map() }),
      getUserSettings: async () => ({}),
      sendPayment: async ({ prepareResponse: p }: { prepareResponse: typeof prepareResponse }) => {
        movements.push({ token: p.tokenIdentifier, units: p.amount });
        return { payment: { id: "synthetic-token-payment", status: "completed", fees: 0n } };
      },
    };
    const wallet = Reflect.construct(BreezWallet, [sdk, "mainnet"]) as BreezWallet;
    const prompts: Prompt[] = [];
    const t = service(wallet, async (p) => { prompts.push(p); });
    await expect(wallet.parseDestination(SPARK)).rejects.toThrow(/token invoices are not supported/);
    await expect(t.service.quote({ destination: SPARK, amount: 1000, currency: "sats" })).rejects.toThrow(/token invoices are not supported/);
    // Defense in depth if an SDK prepare response changes the asset after parsing.
    await expect(wallet.prepareSend({ type: "spark_address", value: SPARK }, 1000)).rejects.toThrow(/token payments are not supported/);
    expect(prompts).toEqual([]);
    expect(movements).toEqual([]);
  });

  it("reconciles known pending payments settled while the process was stopped", async () => {
    const wallet = new FakeWallet({ balanceSats: 300_000, feeSats: 3 });
    const send = wallet.send.bind(wallet);
    // Actual wallet records the completed transfer, but the original request
    // only receives a pending snapshot (as with an asynchronous payment).
    wallet.send = async (p, id) => ({ ...await send(p, id), status: "pending" });
    const t = service(wallet);
    const q = await t.service.quote({ destination: SPARK, amount: 1000, currency: "sats" });
    const paid = await t.service.pay(q.quote_id);
    expect(paid.status).toBe("pending");
    t.store.db.prepare("UPDATE payments SET sent_at = ? WHERE id = ?").run(now() - 3600, paid.payment_id);
    const lookup = vi.spyOn(wallet, "findPayment");
    const restarted = new PaymentService(t.deps);
    restarted.attachWallet(wallet);
    await restarted.reconcile(wallet);
    expect(await restarted.status(paid.payment_id)).toMatchObject({ status: "sent" });
    expect(lookup).toHaveBeenCalledWith(expect.objectContaining({ walletPaymentId: expect.any(String) }));
    expect(restarted.receipt(paid.payment_id).text).toContain("Amount     : 1,000 sats");
    expect(wallet.sent).toHaveLength(1);
  });

  it("an old limit approval cannot undo later emergency tightening", async () => {
    let complete!: () => void;
    let pending!: () => void;
    const prompted = new Promise<void>((resolve) => { pending = resolve; });
    const wait = new Promise<void>((resolve) => { complete = resolve; });
    const t = service(new FakeWallet(), async () => { pending(); await wait; });
    await t.service.setLimits({ per_tx: 50_000, daily: 200_000, currency: "sats" });
    const oldRaise = t.service.setLimits({ per_tx: 100_000, currency: "sats" });
    await prompted;
    await t.service.setLimits({ daily: 0, per_tx: 0, currency: "sats" });
    expect(t.service.getLimits()).toMatchObject({ per_tx_sats: 0, daily_sats: 0 });
    complete();
    await expect(oldRaise).rejects.toThrow(/limits changed/);
    expect(t.service.getLimits()).toMatchObject({ per_tx_sats: 0, daily_sats: 0 });
  });
});


describe("security audit: payment server redirects", () => {
  it("blocks an HTTPS-to-HTTP redirect before contacting a rebound host", async () => {
    let lookups = 0;
    vi.spyOn(dns, "lookup").mockImplementation(async () => {
      lookups++;
      // Initial guard check and HTTPS connection resolve publicly; the
      // redirect's later connection resolves to loopback. No socket opens.
      return [{ address: lookups <= 2 ? "8.8.8.8" : "127.0.0.1", family: 4 }] as never;
    });
    const targets: Array<{ url: string; address: string }> = [];
    const original = (async (input: RequestInfo | URL) => {
      const req = input as Request;
      const url = new URL(req.url);
      const addresses = await dns.lookup(url.hostname, { all: true });
      targets.push({ url: req.url, address: addresses[0]!.address });
      return targets.length === 1
        ? new Response(null, { status: 302, headers: { location: `http://${url.hostname}/internal` } })
        : new Response("synthetic internal response");
    }) as typeof fetch;
    const guarded = guardFetch(original, assertPublicHost);
    await expect(guarded("https://synthetic-rebinding-audit.example/lnurl")).rejects.toThrow(/require https/);
    expect(targets).toEqual([
      { url: "https://synthetic-rebinding-audit.example/lnurl", address: "8.8.8.8" },
    ]);
    // Without a cached verdict, the third lookup would happen in the
    // redirect guard and reject loopback before original() connected.
    expect(lookups).toBe(2);
  });
});
