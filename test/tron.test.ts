import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalCodes, type CodeChannel } from "../src/approvals.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/db/index.js";
import { PaymentService } from "../src/payments.js";
import { FakeWallet } from "../src/wallet/fake.js";
import { TRON_USDT_PROVIDER, TronUsdt, decimalToUnits, isTronAddress, type GasFreeAccount, type GasFreeRequest, type Trc20Lookup } from "../src/wallet/tron.js";
import { WithTronUsdt } from "../src/wallet/with-tron.js";

const USDT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const TO = "TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7";
const GASFREE_ADDR = "TGasFreeAddrxxxxxxxxxxxxxxxxxxxxx";

/** A GasFree provider and account in memory. `submit` decides what each transfer does. */
function fakeGasFree(opts: { balance?: bigint; fee?: number } = {}) {
  const state = {
    nonce: 0,
    active: true,
    allowSubmit: true,
    balance: opts.balance ?? 50_000_000n,
    transfers: [] as Array<{ recipient: string; amount: bigint; maxFee: bigint }>,
    traces: new Map<string, { state: string; txnHash?: string; txnAmount?: string; txnTotalFee?: string }>(),
    chain: [] as Array<{ txId: string; to: string; value: string; timestampMs: number }>,
    submit: (_n: number): "ok" | "lost" | "rejected" => "ok",
  };
  const fee = opts.fee ?? 1_000_000;
  const request: GasFreeRequest = async (_m, p) => {
    if (p.startsWith("/api/v1/address/")) return { gasFreeAddress: GASFREE_ADDR, active: state.active, nonce: state.nonce, allowSubmit: state.allowSubmit, assets: [{ tokenAddress: USDT, frozen: 0 }] };
    if (p === "/api/v1/config/token/all") return { tokens: [{ tokenAddress: USDT, transferFee: fee, activateFee: 2_000_000, symbol: "USDT" }] };
    if (p.startsWith("/api/v1/gasfree/")) return state.traces.get(p.split("/").pop()!) ?? { state: "WAITING" };
    throw new Error(`unexpected ${p}`);
  };
  const account: GasFreeAccount = {
    getAddress: async () => GASFREE_ADDR,
    getTokenBalance: async () => state.balance,
    async transfer({ recipient, amount }, { transferMaxFee }) {
      if (BigInt(fee) > transferMaxFee) throw new Error("The transfer operation exceeds the transfer max fee.");
      const outcome = state.submit(state.nonce);
      if (outcome === "rejected") throw new Error("Gas free provider error (InsufficientBalanceException): insufficient balance.");
      state.transfers.push({ recipient, amount, maxFee: transferMaxFee });
      const n = state.nonce++;
      const id = `trace-${n}`;
      state.traces.set(id, { state: "INPROGRESS" });
      if (outcome === "lost") throw new Error("fetch failed");
      return { hash: id, fee: BigInt(fee) };
    },
    dispose() {},
    _ownerAccount: { getAddress: async () => "TOwnerEoaxxxxxxxxxxxxxxxxxxxxxxxx" },
  };
  const trc20: Trc20Lookup = async () => state.chain;
  return { state, request, account, trc20 };
}

function makeTron(g: ReturnType<typeof fakeGasFree>, now?: () => number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-tron-"));
  return new TronUsdt({ account: g.account, request: g.request, trc20: g.trc20, usdt: USDT, dataDir: dir, now });
}

describe("Tron USDT (GasFree)", () => {
  it("validates Tron address checksums", () => {
    expect(isTronAddress(USDT)).toBe(true);
    expect(isTronAddress(TO)).toBe(true);
    expect(isTronAddress("TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6u")).toBe(false);
  });

  it("caps the fee at the approved one and reads the outcome from the trace", async () => {
    const g = fakeGasFree();
    const tron = makeTron(g);
    expect(await tron.send("pay_1", TO, 20, 1)).toEqual({ status: "pending" });
    expect(g.state.transfers).toEqual([{ recipient: TO, amount: 20_000_000n, maxFee: 1_000_000n }]);
    g.state.traces.set("trace-0", { state: "SUCCEED", txnHash: "ab".repeat(32), txnAmount: "20000000", txnTotalFee: "1000000" });
    expect(await tron.status("pay_1")).toEqual({ status: "completed", txHash: "ab".repeat(32), delivered: 20, fee: 1 });
    g.state.traces.set("trace-0", { state: "FAILED" });
    expect((await tron.status("pay_1")).status).toBe("failed");
  });

  it("never submits a payment twice, even when the response was lost", async () => {
    const g = fakeGasFree();
    let t = 1_000;
    const tron = makeTron(g, () => t);
    g.state.submit = () => "lost";
    await expect(tron.send("pay_1", TO, 5, 1)).rejects.toThrow(/fetch failed/);
    g.state.submit = () => "ok";
    // A retry returns the journaled payment's status instead of signing again.
    expect(await tron.send("pay_1", TO, 5, 1)).toEqual({ status: "pending" });
    expect(g.state.transfers).toHaveLength(1);
    // Found on chain: completed, with its tx.
    g.state.chain.push({ txId: "cd".repeat(32), to: TO, value: "5000000", timestampMs: 1_000_000 });
    expect(await tron.status("pay_1")).toMatchObject({ status: "completed", txHash: "cd".repeat(32), delivered: 5 });
  });

  it("calls a lost submission failed only once it expired with its nonce unused", async () => {
    const g = fakeGasFree();
    let t = 1_000;
    const tron = makeTron(g, () => t);
    g.state.submit = () => "lost";
    await expect(tron.send("pay_1", TO, 5, 1)).rejects.toThrow();
    expect((await tron.status("pay_1")).status).toBe("pending");
    t += 2_000;
    // Its nonce was used (queued) but nothing is on chain: can't tell, so it stays reserved.
    await expect(tron.status("pay_1")).rejects.toThrow(/can't be confirmed/);
    g.state.nonce = 0;
    expect((await tron.status("pay_1")).status).toBe("failed");
  });

  it("frees a payment GasFree provably refused", async () => {
    const g = fakeGasFree();
    const tron = makeTron(g);
    g.state.submit = () => "rejected";
    await expect(tron.send("pay_1", TO, 5, 1)).rejects.toThrow(/refused.*Nothing was sent/);
    expect(tron.notSent("pay_1")).toBe(true);
    const w = new WithTronUsdt(new FakeWallet(), tron);
    expect(await w.findPayment({ idempotencyKey: "pay_1" })).toBeUndefined();
    // Nothing went out, so trying again is allowed.
    g.state.submit = () => "ok";
    expect((await tron.send("pay_1", TO, 5, 1)).status).toBe("pending");
  });

  it("keeps a payment reserved after an ambiguous provider error", async () => {
    const g = fakeGasFree();
    const tron = makeTron(g);
    const realTransfer = g.account.transfer;
    g.account.transfer = async () => {
      throw new Error("Gas free provider error (InternalServerException): try later.");
    };
    await expect(tron.send("pay_1", TO, 5, 1)).rejects.toThrow(/InternalServerException/);
    expect(tron.notSent("pay_1")).toBe(false);
    g.account.transfer = realTransfer;
    // Not provably refused: never signed again.
    expect((await tron.send("pay_1", TO, 5, 1)).status).toBe("pending");
    expect(g.state.transfers).toHaveLength(0);
  });

  it("refuses while another transfer is pending, and without enough USDT", async () => {
    const g = fakeGasFree({ balance: 3_000_000n });
    const tron = makeTron(g);
    await expect(tron.assertFunds(5, 1)).rejects.toThrow(/Not enough Tron USDT: need 6 USDT/);
    g.state.allowSubmit = false;
    await expect(tron.send("pay_1", TO, 1, 1)).rejects.toThrow(/still being processed/);
    expect(tron.has("pay_1")).toBe(false);
  });

  it("reads the WDK Indexer's whole-USDT amounts exactly", () => {
    expect(decimalToUnits("255")).toBe("255000000");
    expect(decimalToUnits("0.000001")).toBe("1");
    expect(decimalToUnits("12.5")).toBe("12500000");
    expect(() => decimalToUnits("1.0000001")).toThrow(/decimals/);
    expect(() => decimalToUnits("-1")).toThrow();
  });

  it("is off unless both GasFree credentials are set", () => {
    expect(loadConfig({}).tronUsdt).toBeUndefined();
    const keys = { GASFREE_API_KEY: "k", GASFREE_API_SECRET: "s", TESTNET_GASFREE_API_KEY: "tk", TESTNET_GASFREE_API_SECRET: "ts" };
    expect(loadConfig({ ...keys, BITDRUM_NETWORK: "mainnet" }).tronUsdt).toMatchObject({ apiKey: "k", apiSecret: "s" });
    expect(loadConfig(keys).tronUsdt).toMatchObject({ apiKey: "tk", apiSecret: "ts" });
    expect(loadConfig({ GASFREE_API_KEY: "k", GASFREE_API_SECRET: "s" }).tronUsdt).toBeUndefined();
    expect(() => loadConfig({ BITDRUM_NETWORK: "mainnet", GASFREE_API_KEY: "k" })).toThrow(/both/);
  });
});

class Capture implements CodeChannel {
  readonly name = "test";
  last?: string;
  body?: string;
  async send(title: string, body: string) {
    this.last = /(\d{6})/.exec(title)?.[1];
    this.body = body;
  }
}

describe("paying from the Tron USDT balance", () => {
  let g: ReturnType<typeof fakeGasFree>;
  let service: PaymentService;
  let channel: Capture;
  let base: FakeWallet;
  let wallet: WithTronUsdt;

  beforeEach(() => {
    g = fakeGasFree();
    base = new FakeWallet({ balanceSats: 0, btcUsdRate: 100_000, feeSats: 3 });
    wallet = new WithTronUsdt(base, makeTron(g));
    channel = new Capture();
    service = new PaymentService({ store: new Store(":memory:"), wallet: async () => wallet, approvalMode: "code", quoteTtlSecs: 300, codes: new ApprovalCodes(600), channels: [channel] });
    service.attachWallet(wallet);
  });

  it("lists the route, quotes exact USDT, shows USDT to the human and pays", async () => {
    const routes = await service.payoutRoutes(TO);
    expect(routes.routes[0]).toMatchObject({ chain: "tron", asset: "USDT", provider: TRON_USDT_PROVIDER, pay_from: "tron_usdt" });

    const quote = await service.quote({ destination: TO, amount: 20, currency: "usd", pay_from: "tron_usdt" });
    // The 1 USDT fee counts toward the limits too, in dollars like the rest: nothing in sats.
    expect(quote).toMatchObject({ balance: "tron", network: "Tron", amount: "20 USDT", network_fee: "1 USDT (GasFree)", counts_toward_limits: "≈ $21.00" });
    expect(JSON.stringify(quote)).not.toContain("sats");
    expect(quote.payout).toMatchObject({ estimated_out: 20, service_fee: 1, service_fee_asset: "USDT", partner_fee_pct: 0, paid_from: "tron_usdt" });
    expect(quote.summary).toContain("Amount: 20 USDT from your Tron USDT balance");
    expect(quote.summary).toContain("Network fee: 1 USDT (GasFree, at most this)");

    // The sats balance is 0: a Tron USDT payment doesn't need it.
    const pending = await service.pay(quote.quote_id);
    expect(channel.body).toContain("20 USDT from your Tron USDT balance");
    const sent = await service.confirm(pending.payment_id, channel.last!);
    expect(sent.status).toBe("pending");
    expect(g.state.transfers).toEqual([{ recipient: TO, amount: 20_000_000n, maxFee: 1_000_000n }]);

    g.state.traces.set("trace-0", { state: "SUCCEED", txnHash: "ef".repeat(32), txnAmount: "20000000" });
    await service.reconcile(wallet, pending.payment_id);
    const status = await service.status(pending.payment_id);
    expect(status).toMatchObject({ status: "sent", balance: "tron", amount: "20 USDT", tx_hash: "ef".repeat(32) });
    const receipt = service.receipt(pending.payment_id);
    expect(receipt.text).toContain("Bitdrum Tron receipt");
    expect(receipt.text).toContain("Amount     : 20 USDT, from the Tron USDT balance");
    expect(receipt.text).not.toMatch(/sats|Bitdrum's 0.5% fee/);
  });

  it("needs a dollar amount and a Tron address", async () => {
    await expect(service.quote({ destination: TO, amount: 5000, currency: "sats", pay_from: "tron_usdt" })).rejects.toThrow(/currency to usd/);
    await expect(service.quote({ destination: "0x52908400098527886E0F7030069857D2E4169EE7", amount: 5, currency: "usd", pay_from: "tron_usdt" })).rejects.toThrow(/Tron addresses only/);
  });

  it("refuses at send time if the USDT fee rose above the approved one", async () => {
    const quote = await service.quote({ destination: TO, amount: 5, currency: "usd", pay_from: "tron_usdt" });
    const pending = await service.pay(quote.quote_id);
    g.state.active = false; // now owes the 2 USDT activation fee too
    const sent = await service.confirm(pending.payment_id, channel.last!);
    expect(sent).toMatchObject({ status: "failed" });
    expect(sent.error).toMatch(/Tron network fee rose from 1 to 3 USDT/);
    expect(g.state.transfers).toHaveLength(0);
  });

  it("settles a pending send by itself, without events from GasFree", async () => {
    vi.useFakeTimers();
    try {
      const quote = await service.quote({ destination: TO, amount: 2, currency: "usd", pay_from: "tron_usdt" });
      const pending = await service.pay(quote.quote_id);
      await service.confirm(pending.payment_id, channel.last!);
      g.state.traces.set("trace-0", { state: "SUCCEED", txnHash: "12".repeat(32), txnAmount: "2000000" });
      await vi.advanceTimersByTimeAsync(10_500);
      expect(await service.status(pending.payment_id)).toMatchObject({ status: "sent", tx_hash: "12".repeat(32) });
    } finally {
      vi.useRealTimers();
      await wallet.close();
    }
  });

  it("reports the separate USDT balance", async () => {
    expect(await service.balance()).toMatchObject({ sats: 0, tron_usdt: 50 });
    expect(await service.fund("tron_usdt")).toMatchObject({ payment_request: GASFREE_ADDR });
  });
});
