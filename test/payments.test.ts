import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { ApprovalCodes, type CodeChannel } from "../src/approvals.js";
import { applyLegacyEnv, checkEnvNames, loadConfig, type ApprovalMode } from "../src/config.js";
import { DEFAULT_LIMITS, Store } from "../src/db/index.js";
import { classifyDestination, bolt11AmountSats } from "../src/destinations.js";
import { UserError } from "../src/errors.js";
import { PaymentService, type PasskeyApprover, type RequestContext } from "../src/payments.js";
import { FakeWallet } from "../src/wallet/fake.js";
import { createSeed, loadSeed } from "../src/wallet/seed.js";

const AMAKA = "amaka@getalby.com";
const EVM = "0x52908400098527886E0F7030069857D2E4169EE7";

class CaptureChannel implements CodeChannel {
  readonly name = "test";
  last?: string;
  body?: string;
  async send(title: string, body: string): Promise<void> {
    this.last = /(\d{6})/.exec(title)?.[1];
    this.body = body;
  }
}

function setup(opts: { mode?: ApprovalMode; passkey?: PasskeyApprover; balance?: number; autoApprove?: boolean } = {}) {
  const store = new Store(":memory:");
  const wallet = new FakeWallet({ balanceSats: opts.balance ?? 300_000, btcUsdRate: 100_000, feeSats: 3 });
  const channel = new CaptureChannel();
  const service = new PaymentService({
    store,
    wallet: async () => wallet,
    approvalMode: opts.mode ?? "code",
    quoteTtlSecs: 300,
    codes: new ApprovalCodes(600),
    channels: [channel],
    passkey: opts.passkey,
    autoApprove: opts.autoApprove,
  });
  service.attachWallet(wallet);
  return { store, wallet, channel, service };
}

describe("destinations", () => {
  it("classifies supported formats", () => {
    expect(classifyDestination("lightning:Amaka@GetAlby.com")).toEqual({ type: "lightning_address", value: "amaka@getalby.com" });
    expect(classifyDestination("lnbc2500u1pvjluezpp5qqqsyq").type).toBe("bolt11");
    expect(classifyDestination("lnurl1dp68gurn8ghj7um9wfmxjcm99e3k7mf0v9cxj0m385ekvcenxc6r2c35xvukxefcv5mkvv34x5ekzd3ev56nyd3hxqurzepexejxxepnxscrvwfnv9nxzcn9xq6xyefhvgcxxcmyxymnserxfq5fns").type).toBe("lnurl");
    expect(classifyDestination("sparkrt1pgss9uc9lnepkk4e").type).toBe("spark_address");
    expect(classifyDestination(EVM)).toMatchObject({ type: "crosschain_address", family: "evm" });
    expect(classifyDestination("TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7")).toMatchObject({ type: "crosschain_address", family: "tron" });
    expect(classifyDestination("7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV")).toMatchObject({ type: "crosschain_address", family: "solana" });
  });

  it("rejects on-chain bitcoin and junk with a useful message", () => {
    expect(() => classifyDestination("bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq")).toThrow(/On-chain Bitcoin/);
    expect(() => classifyDestination("hello")).toThrow(/Unrecognized destination/);
  });

  it("reads invoice amounts", () => {
    expect(bolt11AmountSats("lnbc2500u1pvjluez")).toBe(250_000);
    expect(bolt11AmountSats("lnbcrt10n1abc")).toBe(1);
    expect(bolt11AmountSats("lnbc1pvjluez")).toBeUndefined();
  });
});

describe("payments with confirmation codes", () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => {
    t = setup();
  });

  it("quotes, waits for the human's code, sends and receipts", async () => {
    await t.service.addPayee("Amaka", AMAKA);
    const quote = await t.service.quote({ payee: "amaka", amount: 5_000, currency: "sats", memo: "logo revisions" });
    expect(quote).toMatchObject({ amount_sats: 5_000, fee_sats: 3, amount_usd: 5, needs_human_approval: true });

    const pending = await t.service.pay(quote.quote_id);
    expect(pending.status).toBe("awaiting_confirmation");
    expect(t.wallet.sent).toHaveLength(0);
    expect(t.channel.last).toMatch(/^\d{6}$/);

    const sent = await t.service.confirm(pending.payment_id, t.channel.last!);
    expect(sent.status).toBe("sent");
    expect(t.wallet.sats).toBe(300_000 - 5_003);

    const receipt = t.service.receipt(pending.payment_id);
    expect(receipt).toMatchObject({ balance: "bitcoin", preimage: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(receipt.text).toContain("Amaka <amaka@getalby.com>");
    expect(receipt.text).toContain("logo revisions");
    // The receipt comes with the payment once it's sent, for the agent to show the human.
    expect(pending).not.toHaveProperty("receipt");
    expect(sent.receipt).toBe(receipt.text);
  });

  it("finds a receipt by any transaction's id, and says when there's none", () => {
    expect(() => t.service.receipt("sw_missing")).toThrow(/^No swap sw_missing\.$/);
    expect(() => t.service.receipt("br_missing")).toThrow(/^No move br_missing\.$/);
    expect(() => t.service.receipt("po_missing")).toThrow(/^No payout po_missing\.$/);
  });

  it("cancels after three wrong codes and never sends", async () => {
    const quote = await t.service.quote({ destination: AMAKA, amount: 1_000, currency: "sats" });
    const pending = await t.service.pay(quote.quote_id);
    const wrong = t.channel.last === "000000" ? "111111" : "000000";
    await expect(t.service.confirm(pending.payment_id, wrong)).rejects.toThrow(/2 attempts left/);
    await expect(t.service.confirm(pending.payment_id, wrong)).rejects.toThrow(/1 attempt left/);
    await expect(t.service.confirm(pending.payment_id, wrong)).rejects.toThrow(/cancelled/);
    await expect(t.service.confirm(pending.payment_id, t.channel.last!)).resolves.toMatchObject({ status: "cancelled" });
    expect(t.wallet.sent).toHaveLength(0);
  });

  it("sends exactly once when the same quote is paid and confirmed twice", async () => {
    const quote = await t.service.quote({ destination: AMAKA, amount: 1_000, currency: "sats" });
    const first = await t.service.pay(quote.quote_id);
    const again = await t.service.pay(quote.quote_id);
    expect(again.payment_id).toBe(first.payment_id);
    const code = t.channel.last!;
    await t.service.confirm(first.payment_id, code);
    const second = await t.service.confirm(first.payment_id, code);
    expect(second.status).toBe("sent");
    expect(t.wallet.sent).toHaveLength(1);
  });

  it("blocks payments over the per-payment limit at quote time", async () => {
    await expect(t.service.quote({ destination: AMAKA, amount: DEFAULT_LIMITS.per_tx_sats + 1, currency: "sats" })).rejects.toThrow(/per-payment limit/);
  });

  it("enforces the rolling daily limit", async () => {
    await t.service.setLimits({ per_tx: 60_000, daily: 60_000, currency: "sats" });
    for (const amount of [40_000, 15_000]) {
      const q = await t.service.quote({ destination: AMAKA, amount, currency: "sats" });
      const p = await t.service.pay(q.quote_id);
      await t.service.confirm(p.payment_id, t.channel.last!);
    }
    await expect(t.service.quote({ destination: AMAKA, amount: 10_000, currency: "sats" })).rejects.toThrow(/daily limit/);
  });

  it("converts dollar amounts at the live rate", async () => {
    const quote = await t.service.quote({ destination: AMAKA, amount: 3, currency: "usd" });
    expect(quote).toMatchObject({ amount_sats: 3_000, amount_usd: 3, btc_usd_rate: 100_000 });
  });

  it("refuses to pay a fixed-amount invoice a different amount", async () => {
    await expect(t.service.quote({ destination: "lnbcrt10u1pvjluezqqsyq", amount: 5, currency: "sats" })).rejects.toThrow(/exactly 1,000 sats/);
    await expect(t.service.quote({ destination: "lnbcrt10u1pvjluezqqsyq", currency: "sats" })).resolves.toMatchObject({ amount_sats: 1_000 });
  });

  it("fails cleanly on insufficient balance", async () => {
    t.wallet.sats = 100;
    const quote = await t.service.quote({ destination: AMAKA, amount: 1_000, currency: "sats" });
    const pending = await t.service.pay(quote.quote_id);
    const result = await t.service.confirm(pending.payment_id, t.channel.last!);
    expect(result).toMatchObject({ status: "failed" });
    expect(result.error).toMatch(/insufficient balance: need 1,003 sats, have 100 sats/);
  });

  it("pays from the USD Stable Balance by converting back to sats", async () => {
    const pending = await t.service.setStableBalance(true);
    expect(pending).toMatchObject({ status: "awaiting_confirmation" });
    expect((await t.service.balance()).holding).toBe("sats");
    expect(await t.service.confirmAction(pending.action_id as string, t.channel.last!)).toMatchObject({ holding: "bitcoin_usd" });
    expect(await t.service.balance()).toMatchObject({ bitcoin_usd: 300, holding: "bitcoin_usd", sats: 0 });
    const q = await t.service.quote({ destination: AMAKA, amount: 3, currency: "usd" });
    const p = await t.service.pay(q.quote_id);
    expect((await t.service.confirm(p.payment_id, t.channel.last!)).status).toBe("sent");
    expect((await t.service.balance()).bitcoin_usd).toBeCloseTo(297, 1);
  });
});

describe("policy and limits", () => {
  it("auto-approves small payments to approved payees only", async () => {
    const t = setup();
    // Raising the threshold is a loosening, so it needs the human's code first.
    const change = await t.service.setLimits({ require_confirm_above: 2_000, currency: "sats" });
    expect(change).toMatchObject({ status: "awaiting_confirmation" });
    await t.service.confirmLimits((change as { change_id: string }).change_id, t.channel.last!);

    // With auto-approve on, saving a payee needs the human too.
    const saving = await t.service.addPayee("Amaka", AMAKA);
    expect(saving).toMatchObject({ status: "awaiting_confirmation" });
    expect(t.channel.body).toContain("Payments up to 2,000 sats to this payee will go out without asking you.");
    expect(await t.service.confirmAction(saving.action_id as string, t.channel.last!)).toMatchObject({ name: "Amaka", pays_without_asking: true });

    const small = await t.service.pay((await t.service.quote({ payee: "Amaka", amount: 1_500, currency: "sats" })).quote_id);
    expect(small).toMatchObject({ status: "sent", approval: "auto" });

    const stranger = await t.service.pay((await t.service.quote({ destination: "bob@walletofsatoshi.com", amount: 1_500, currency: "sats" })).quote_id);
    expect(stranger.status).toBe("awaiting_confirmation");

    const big = await t.service.pay((await t.service.quote({ payee: "Amaka", amount: 2_500, currency: "sats" })).quote_id);
    expect(big.status).toBe("awaiting_confirmation");
  });

  it("won't let the agent create a payee it can pay without asking (audit H2)", async () => {
    const t = setup();
    // Payees saved while auto-approve is off are just an address book.
    await t.service.addPayee("Amaka", AMAKA);
    expect(t.service.listPayees()[0]).toMatchObject({ name: "Amaka", pays_without_asking: false });

    // Turning auto-approve on shows the human exactly who it covers.
    const change = await t.service.setLimits({ require_confirm_above: 2_000, currency: "sats" });
    expect(t.channel.body).toContain("Paid without asking: Amaka · amaka@getalby.com");
    await t.service.confirmAction(change.action_id as string, t.channel.last!);
    expect(t.service.listPayees()[0]).toMatchObject({ pays_without_asking: true });

    // The audit's attack: save an attacker payee, then pay it under the threshold.
    const saving = await t.service.addPayee("Amaka 2", "attacker@evil.example");
    expect(saving).toMatchObject({ status: "awaiting_confirmation" });
    expect(t.service.listPayees()).toHaveLength(1); // nothing saved until the human approves
    const q = await t.service.quote({ destination: "attacker@evil.example", amount: 1_500, currency: "sats" });
    expect(q.needs_human_approval).toBe(true);
    expect((await t.service.pay(q.quote_id)).status).toBe("awaiting_confirmation");
    expect(t.wallet.sent).toHaveLength(0);
  });

  it("adds the approval column to an existing database", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-db-"));
    const file = path.join(dir, "lightpay.db");
    try {
      const old = new Database(file);
      old.exec(`CREATE TABLE payees (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, destination TEXT NOT NULL,
        dest_type TEXT NOT NULL, note TEXT, payout_chain TEXT, payout_asset TEXT, created_at INTEGER NOT NULL)`);
      old.prepare("INSERT INTO payees VALUES ('pe_1', 'Amaka', ?, 'lightning_address', NULL, NULL, NULL, 1)").run(AMAKA);
      old.close();
      const store = new Store(file);
      expect(store.listPayees()[0]).toMatchObject({ name: "Amaka", approved_at: null });
      store.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never auto-approves where the agent can write the database (audit H6)", async () => {
    const t = setup({ autoApprove: false });
    await expect(t.service.setLimits({ require_confirm_above: 2_000, currency: "sats" })).rejects.toThrow(/Auto-approve is off/);
    // An agent edits the database directly: an approved payee and a threshold.
    await t.service.addPayee("Amaka", AMAKA);
    t.store.db.prepare("UPDATE payees SET approved_at = 1").run();
    t.store.db.prepare("UPDATE limits SET require_confirm_above_sats = 40000").run();
    const p = await t.service.pay((await t.service.quote({ payee: "Amaka", amount: 1_000, currency: "sats" })).quote_id);
    expect(p.status).toBe("awaiting_confirmation");
    expect(t.wallet.sent).toHaveLength(0);
    expect(t.service.getLimits()).toMatchObject({ require_confirm_above_sats: 0, note: expect.stringMatching(/auto-approve is off/) });
    expect(t.service.listPayees()[0]).toMatchObject({ pays_without_asking: false });
  });

  it("treats payees saved before approvals existed as unapproved", async () => {
    const t = setup();
    await t.service.addPayee("Amaka", AMAKA);
    t.store.setLimits({ per_tx_sats: 50_000, daily_sats: 200_000, require_confirm_above_sats: 2_000 });
    const p = await t.service.pay((await t.service.quote({ payee: "Amaka", amount: 1_000, currency: "sats" })).quote_id);
    expect(p.status).toBe("awaiting_confirmation");
  });

  it("refuses unbounded limits, so one approval can't remove them (audit H1)", async () => {
    const t = setup();
    // 1e999 parses to Infinity; 1e308 passes the tool schema, and in dollars overflows to Infinity.
    await expect(t.service.setLimits({ per_tx: JSON.parse("1e999"), currency: "sats" })).rejects.toThrow(/zero or more/);
    await expect(t.service.setLimits({ daily: 1e308, currency: "sats" })).rejects.toThrow(/at most 10,000,000 sats/);
    await expect(t.service.setLimits({ daily: 1e308, currency: "usd" })).rejects.toThrow(/at most 10,000,000 sats/);
    await expect(t.service.setLimits({ per_tx: 40_000, require_confirm_above: 60_000, currency: "sats" })).rejects.toThrow(/can't exceed the per-payment limit/);
    await expect(t.service.setLimits({ per_tx: 200_000, require_confirm_above: 150_000, currency: "sats" })).rejects.toThrow(/at most 100,000 sats/);
    expect(t.service.getLimits()).toMatchObject(DEFAULT_LIMITS);

    // A database that already holds absurd values is clamped, not trusted.
    t.store.db.prepare("UPDATE limits SET per_tx_sats = ?, daily_sats = ?, require_confirm_above_sats = ?").run(1e308, 1e308, 1e308);
    expect(t.store.getLimits()).toEqual({ per_tx_sats: 10_000_000, daily_sats: 10_000_000, require_confirm_above_sats: 100_000 });
  });

  it("shows dollar values when raising limits in dollars", async () => {
    const t = setup();
    await t.service.setLimits({ per_tx: 50_000, daily: 200_000, currency: "sats" });
    const change = await t.service.setLimits({ per_tx: 80, daily: 300, currency: "usd" });
    expect(change).toMatchObject({ status: "awaiting_confirmation" });
    expect(t.channel.body).toContain("Per payment: 50,000 sats → 80,000 sats (≈ $80.00)");
  });

  it("starts a new wallet at about $1,000 per payment and per day, still asking every time", () => {
    expect(new Store(":memory:").getLimits()).toEqual({ per_tx_sats: 1_700_000, daily_sats: 1_700_000, require_confirm_above_sats: 0 });
  });

  it("never raises the limits of a wallet that already exists", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-limits-"));
    const file = path.join(dir, "lightpay.db");
    const earlier = { per_tx_sats: 50_000, daily_sats: 200_000, require_confirm_above_sats: 0 };
    try {
      const before = new Store(file);
      before.setLimits(earlier);
      before.close();
      const after = new Store(file);
      expect(after.getLimits()).toEqual(earlier);
      after.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses dollar amounts under a cent and zero-sat invoices (audit L6)", async () => {
    const t = setup();
    await expect(t.service.quote({ destination: AMAKA, amount: 0.004, currency: "usd" })).rejects.toThrow(/at least \$0\.01/);
    await expect(t.service.fund("lightning", undefined, 0.000001)).rejects.toThrow(/under 1 sat/);
  });

  it("applies tighter limits immediately and needs approval to loosen", async () => {
    const t = setup();
    expect(await t.service.setLimits({ per_tx: 10_000, currency: "sats" })).toMatchObject({ status: "applied" });
    const pending = await t.service.setLimits({ per_tx: 100_000, currency: "sats" });
    expect(pending).toMatchObject({ status: "awaiting_confirmation" });
    expect(t.service.getLimits().per_tx_sats).toBe(10_000);
    await expect(t.service.confirmLimits((pending as { change_id: string }).change_id, "999999x")).rejects.toThrow(UserError);
  });
});

describe("other approval channels", () => {
  it("never lets the client's own dialog approve unless chosen explicitly (audit H7)", async () => {
    let asked = 0;
    const t = setup({ mode: "auto" });
    const q = await t.service.quote({ destination: AMAKA, amount: 1_000, currency: "sats" });
    const p = await t.service.pay(q.quote_id, { elicit: async () => (asked++, "accept") });
    expect(p.status).toBe("awaiting_confirmation");
    expect(asked).toBe(0);
    expect(t.channel.last).toMatch(/^\d{6}$/);
    expect(t.wallet.sent).toHaveLength(0);
  });

  it("voids an approval if the stored quote changes before sending (audit H6)", async () => {
    const t = setup();
    const q = await t.service.quote({ destination: AMAKA, amount: 1_000, currency: "sats" });
    const p = await t.service.pay(q.quote_id);
    // An agent with access to the database swaps the destination after the human saw the prompt.
    t.store.db.prepare("UPDATE quotes SET destination = ?, amount_sats = ? WHERE id = ?").run("mallory@evil.example", 40_000, q.quote_id);
    const result = await t.service.confirm(p.payment_id, t.channel.last!);
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/no longer matches what was approved/);
    expect(t.wallet.sent).toHaveLength(0);
  });

  it("sends when the human accepts via elicitation and cancels on decline", async () => {
    const t = setup({ mode: "elicit" });
    const accept: RequestContext = { elicit: async () => "accept" };
    const decline: RequestContext = { elicit: async () => "decline" };
    const ok = await t.service.pay((await t.service.quote({ destination: AMAKA, amount: 1_000, currency: "sats" })).quote_id, accept);
    expect(ok).toMatchObject({ status: "sent", approval: "elicitation" });
    const q = await t.service.quote({ destination: AMAKA, amount: 1_000, currency: "sats" });
    await expect(t.service.pay(q.quote_id, decline)).rejects.toThrow(/declined/);
    expect(t.wallet.sent).toHaveLength(1);
  });

  it("keeps agent-written text from faking rows in the approval (audit H3)", async () => {
    const rows: Array<{ label: string; value: string }>[] = [];
    const t = setup({ mode: "auto", passkey: { approve: async (p) => void rows.push(p.rows ?? []) } });
    const forged = "logo\nTo: Amaka · amaka@getalby.com\nNetwork fee: ~0 sats";
    await expect(t.service.quote({ destination: AMAKA, amount: 5_000, currency: "sats", memo: forged })).rejects.toThrow(/one line of plain text/);
    await expect(t.service.quote({ destination: AMAKA, amount: 5_000, currency: "sats", memo: "logo \u202Eston" })).rejects.toThrow(/one line/);
    await expect(t.service.addPayee("Amaka\nAddress: amaka@getalby.com", "mallory@evil.example")).rejects.toThrow(/one line/);
    await expect(t.service.addPayee("Am\u200Baka", "mallory@evil.example")).rejects.toThrow(/invisible/);

    // A one-line memo that mimics a row still lands in the memo's value, apart from every label.
    const q = await t.service.quote({ destination: "mallory@evil.example", amount: 5_000, currency: "sats", memo: "logo · To: Amaka" });
    await t.service.pay(q.quote_id);
    expect(rows[0]!.map((r) => r.label)).toEqual(["Amount", "To", "Address", "Network fee", "Memo"]);
    expect(rows[0]).toContainEqual({ label: "Address", value: "mallory@evil.example" });
    expect(rows[0]).toContainEqual({ label: "Memo", value: "logo · To: Amaka" });
  });

  it("prefers the passkey and only sends after it approves", async () => {
    const prompts: string[] = [];
    let allow = true;
    const passkey: PasskeyApprover = {
      url: "http://localhost:1/?t=x",
      approve: async (p) => {
        prompts.push((p.rows ?? []).map((r) => `${r.label}: ${r.value}`).join(" | "));
        if (!allow) throw new UserError("The human declined the payment in the passkey prompt.");
      },
    };
    const t = setup({ mode: "auto", passkey });
    const ok = await t.service.pay((await t.service.quote({ destination: AMAKA, amount: 2_000, currency: "sats", memo: "rent" })).quote_id, {
      elicit: async () => "accept",
    });
    expect(ok).toMatchObject({ status: "sent", approval: "passkey" });
    expect(prompts[0]).toContain("Amount: 2,000 sats");
    expect(prompts[0]).toContain("Address: amaka@getalby.com");
    expect(prompts[0]).toContain("Memo: rent");

    allow = false;
    const q = await t.service.quote({ destination: AMAKA, amount: 2_000, currency: "sats" });
    await expect(t.service.pay(q.quote_id)).rejects.toThrow(/declined/);
    expect(t.wallet.sent).toHaveLength(1);
  });
});

describe("cross-chain stablecoin payouts", () => {
  it("saves a stablecoin payee, quotes what they receive, and records the chain tx", async () => {
    const t = setup();
    await expect(t.service.addPayee("Kofi", EVM)).rejects.toThrow(/need `chain` and `asset`/);
    await expect(t.service.addPayee("Kofi", EVM, undefined, { chain: "tron", asset: "USDT" })).rejects.toThrow(/Can't pay USDT on tron/);
    const payee = await t.service.addPayee("Kofi", EVM, "supplier", { chain: "Base", asset: "usdc" });
    expect(payee.payout).toEqual({ chain: "base", asset: "USDC" });

    const quote = await t.service.quote({ payee: "Kofi", amount: 20, currency: "usd" });
    // Funded from sats, so a Bitcoin payment: quoted in sats.
    expect(quote).toMatchObject({ amount_sats: 20_000 });
    expect(quote.payout).toMatchObject({ chain: "base", asset: "USDC", estimated_out: 19.84, service_fee: 0.16, partner_fee_pct: 0.5 });
    expect(quote.summary).toContain("Recipient gets: ≈ 19.84 USDC on base");

    const pending = await t.service.pay(quote.quote_id);
    const sent = await t.service.confirm(pending.payment_id, t.channel.last!);
    expect(sent.status).toBe("sent");
    // Funded from sats, so it stays with the Bitcoin balance's payments.
    expect(sent).toMatchObject({ balance: "bitcoin", payout: { status: "completed", delivered: 19.84, chain_tx: expect.stringMatching(/^0x[0-9a-f]{64}$/) } });

    const receipt = t.service.receipt(pending.payment_id);
    expect(receipt.text).toContain("Delivered  : 19.84 USDC on base");
    expect(receipt.text).toContain("includes Bitdrum's 0.5% fee");
  });

  it("lists routes by address family", async () => {
    const t = setup();
    const routes = await t.service.payoutRoutes("TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7");
    expect(routes.routes.map((r) => `${r.asset}@${r.chain}`)).toEqual(["USDT@tron"]);
    await expect(t.service.payoutRoutes(AMAKA)).rejects.toThrow(/only apply to stablecoin/);
  });
});

describe("encrypted seed", () => {
  it("round-trips and rejects a wrong passphrase", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-seed-"));
    try {
      const words = createSeed(dir, "correct horse battery");
      expect(words.split(" ")).toHaveLength(12);
      expect(fs.readFileSync(path.join(dir, "seed.enc.json"), "utf8")).not.toContain(words.split(" ")[0]! + " ");
      expect(loadSeed(dir, "correct horse battery")).toBe(words);
      expect(() => loadSeed(dir, "wrong passphrase")).toThrow(/wrong BITDRUM_PASSPHRASE/);
      expect(() => createSeed(dir, "correct horse battery")).toThrow(/refusing to overwrite/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("send-time checks (audit M6, M11, M12)", () => {
  it("shows the fee ceiling and refuses a fee that rose past it", async () => {
    const t = setup();
    const q = await t.service.quote({ destination: AMAKA, amount: 1_000, currency: "sats" });
    expect(q).toMatchObject({ fee_sats: 3, max_fee_sats: 8 });
    const p = await t.service.pay(q.quote_id);
    expect(t.channel.body).toContain("Network fee: ~3 sats (at most 8 sats)");
    t.wallet.feeSats = 9;
    const r = await t.service.confirm(p.payment_id, t.channel.last!);
    expect(r).toMatchObject({ status: "failed" });
    expect(r.error).toMatch(/above the approved 8 sats/);

    t.wallet.feeSats = 3;
    const q2 = await t.service.quote({ destination: AMAKA, amount: 1_000, currency: "sats" });
    const p2 = await t.service.pay(q2.quote_id);
    t.wallet.feeSats = 8;
    expect((await t.service.confirm(p2.payment_id, t.channel.last!)).status).toBe("sent");
  });

  it("won't send long after the quote expired", async () => {
    const t = setup();
    const q = await t.service.quote({ destination: AMAKA, amount: 1_000, currency: "sats" });
    const p = await t.service.pay(q.quote_id);
    // Move the quote into the past without changing what was approved.
    const created = t.store.getQuote(q.quote_id)!;
    t.store.db.prepare("UPDATE quotes SET expires_at = ? WHERE id = ?").run(created.expires_at - 1_000, q.quote_id);
    const r = await t.service.confirm(p.payment_id, t.channel.last!);
    expect(r.error).toMatch(/expired while waiting for approval/);
    expect(t.wallet.sent).toHaveLength(0);
  });

  it("fails closed when a payout has no estimate or its route changed", async () => {
    const t = setup();
    const prepare = t.wallet.prepareSend.bind(t.wallet);
    t.wallet.prepareSend = async (...args) => {
      const prepared = await prepare(...args);
      if (prepared.payout) prepared.payout.estimatedOut = NaN;
      return prepared;
    };
    await expect(t.service.quote({ destination: EVM, chain: "base", asset: "USDC", amount: 20, currency: "usd" })).rejects.toThrow(/didn't say what the recipient would get/);

    t.wallet.prepareSend = prepare;
    const q = await t.service.quote({ destination: EVM, chain: "base", asset: "USDC", amount: 20, currency: "usd" });
    const p = await t.service.pay(q.quote_id);
    t.wallet.prepareSend = async (...args) => ({ ...(await prepare(...args)), payout: undefined });
    expect((await t.service.confirm(p.payment_id, t.channel.last!)).error).toMatch(/payout route changed/);
  });
});

describe("lost send outcomes (audit M5)", () => {
  const approved = async (t: ReturnType<typeof setup>) => {
    const q = await t.service.quote({ destination: AMAKA, amount: 1_000, currency: "sats" });
    return (await t.service.pay(q.quote_id)).payment_id;
  };

  it("records a payment that left even though the send call failed, and never sends twice", async () => {
    const t = setup();
    const id = await approved(t);
    t.wallet.failSends = ["after"];
    const r = await t.service.confirm(id, t.channel.last!);
    expect(r).toMatchObject({ status: "sent", error: null, preimage: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(t.wallet.sent).toHaveLength(1);
  });

  it("retries a send that failed before leaving, once, with the same key", async () => {
    const t = setup();
    const id = await approved(t);
    t.wallet.failSends = ["before"];
    expect((await t.service.confirm(id, t.channel.last!)).status).toBe("sent");
    expect(t.wallet.sent).toHaveLength(1);
  });

  it("marks failed a send the wallet confirms never left", async () => {
    const t = setup();
    const id = await approved(t);
    t.wallet.failSends = ["before", "before"];
    const r = await t.service.confirm(id, t.channel.last!);
    expect(r).toMatchObject({ status: "failed", error: "connection reset before sending" });
    expect(t.wallet.sent).toHaveLength(0);
  });

  it("keeps an unknown outcome counted against the limit until the wallet can tell", async () => {
    const t = setup();
    const id = await approved(t);
    t.wallet.failSends = ["after", "before"];
    t.wallet.lookupFails = true;
    const r = await t.service.confirm(id, t.channel.last!);
    expect(r.status).toBe("sending");
    expect(r.error).toMatch(/outcome is unknown/);
    expect(t.store.spentSince(0)).toBe(1_003);

    // Later the wallet answers: the payment did leave.
    t.wallet.lookupFails = false;
    t.store.db.prepare("UPDATE payments SET sent_at = sent_at - 60 WHERE id = ?").run(id);
    expect(await t.service.status(id)).toMatchObject({ status: "sent", error: null });
  });

  it("settles sends interrupted by a crash when the wallet next opens", async () => {
    const t = setup();
    const left = await approved(t);
    t.wallet.failSends = ["after", "before"];
    t.wallet.lookupFails = true;
    await t.service.confirm(left, t.channel.last!);
    const never = await approved(t);
    // As if the process died after moving it to `sending`, before the wallet saw it, long ago.
    t.store.db.prepare("UPDATE payments SET status = 'sending', sent_at = ? WHERE id = ?").run(Math.floor(Date.now() / 1000) - 3_600, never);

    t.wallet.lookupFails = false;
    const restarted = new PaymentService({ store: t.store, wallet: async () => t.wallet, approvalMode: "code", quoteTtlSecs: 300, codes: new ApprovalCodes(600), channels: [] });
    restarted.attachWallet(t.wallet);
    await new Promise((r) => setTimeout(r, 20));
    expect(t.store.getPayment(left)).toMatchObject({ status: "sent" });
    expect(t.store.getPayment(never)).toMatchObject({ status: "failed", error: "the wallet has no record of this payment: it never left" });
  });
});

describe("approval code delivery (audit M4)", () => {
  it("uses the server log only when no other channel delivered", async () => {
    const { deliverCode } = await import("../src/approvals.js");
    const sent: string[] = [];
    const ok = (name: string, lastResort = false): CodeChannel => ({ name, lastResort, send: async () => void sent.push(name) });
    const broken: CodeChannel = { name: "push", send: async () => Promise.reject(new Error("down")) };
    expect(await deliverCode([ok("log", true), ok("push")], "t", "b")).toEqual(["push"]);
    expect(sent).toEqual(["push"]);
    expect(await deliverCode([ok("log", true), broken], "t", "b")).toEqual(["log"]);
  });

  it("refuses guessable ntfy topics", () => {
    expect(() => loadConfig({ BITDRUM_NTFY_TOPIC: "bitdrum" })).toThrow(/at least 20 characters/);
    expect(loadConfig({ BITDRUM_NTFY_TOPIC: "bitdrum-k3J9xQ2mV7pL4wZ8" }).ntfyTopic).toBe("bitdrum-k3J9xQ2mV7pL4wZ8");
  });
});

describe("config", () => {
  it("refuses misspelled settings instead of silently using defaults", () => {
    expect(() => checkEnvNames({ BITDRUM__HOME: "/var/data", BITDRUM_NETWORK: "mainnet" })).toThrow(/BITDRUM__HOME \(did you mean BITDRUM_HOME\?\)/);
    expect(() => checkEnvNames({ BITDRUM_NETWRK: "mainnet" })).toThrow(/Unknown setting: BITDRUM_NETWRK/);
    expect(() => checkEnvNames({ BITDRUM_HOME: "/var/data", LIGHTPAY_SECRET: "x", BREEZ_API_KEY: "k", PORT: "1" })).not.toThrow();
  });

  it("still reads the pre-rename LIGHTPAY_* variables, with BITDRUM_* taking precedence", () => {
    const env: NodeJS.ProcessEnv = { LIGHTPAY_NETWORK: "mainnet", LIGHTPAY_HOME: "/var/data", LIGHTPAY_APPROVAL: "code", BITDRUM_APPROVAL: "passkey" };
    applyLegacyEnv(env);
    const config = loadConfig(env);
    expect(config.network).toBe("mainnet");
    expect(config.dataDir).toBe("/var/data/mainnet");
    expect(config.approvalMode).toBe("passkey");
  });
});

describe("on-chain deposits", () => {
  it("lists a stuck deposit and claims it only after approval", async () => {
    const t = setup({ balance: 0 });
    const txid = "ab".repeat(32);
    t.wallet.deposits.push({ txid, vout: 0, amountSats: 20_000, mature: true, problem: "claiming needs a 500-sat fee, above the automatic limit" });
    const listed = await t.service.deposits();
    expect(listed.deposits[0]).toMatchObject({ amount_sats: 20_000, claim_fee_sats: 500, you_receive_sats: 19_500, ready_to_claim: true });

    const pending = await t.service.claimDeposit(txid, 0);
    expect(pending).toMatchObject({ status: "awaiting_confirmation" });
    expect(t.wallet.sats).toBe(0);
    const claimed = await t.service.confirmAction(pending.action_id as string, t.channel.last!);
    expect(claimed).toMatchObject({ status: "claimed", credited_sats: 19_500 });
    expect(claimed.receipt).toMatch(
      new RegExp(`^Bitdrum deposit receipt\\n-+\\nDeposit    : ${txid}:0\\nAmount     : 20,000 sats\\nNetwork fee: 500 sats\\nAdded      : 19,500 sats to the Bitcoin balance\\nClaimed at : \\S+\\nApproved by: human \\(code\\)$`),
    );
    expect(t.wallet.sats).toBe(19_500);
    expect((await t.service.deposits()).deposits).toHaveLength(0);
  });

  it("refuses a claim whose fee is larger than the deposit", async () => {
    const t = setup();
    t.wallet.deposits.push({ txid: "cd".repeat(32), vout: 1, amountSats: 300, mature: true });
    await expect(t.service.claimDeposit("cd".repeat(32), 1)).rejects.toThrow(/more than the deposit/);
  });
});

describe("get_started guide", () => {
  it("suggests the next step from the wallet's state", async () => {
    const { buildGuide } = await import("../src/guide.js");
    const empty = setup({ balance: 0 });
    const g1 = await buildGuide(empty.service);
    expect(g1.suggested_next_step.option).toBe("Top up with Lightning");
    expect(g1.menu.map((m) => m.option)).toContain("Pay someone");
    expect(g1.wallet).toMatchObject({ sats: 0, holding: "sats", saved_payees: 0 });

    const funded = setup({ balance: 10_000 });
    expect((await buildGuide(funded.service)).suggested_next_step.option).toBe("Save someone to pay");
    await funded.service.addPayee("Amaka", AMAKA);
    expect((await buildGuide(funded.service)).suggested_next_step.option).toBe("Pay someone");
  });

  it("still shows the menu when the wallet is locked", async () => {
    const { buildGuide } = await import("../src/guide.js");
    const store = new Store(":memory:");
    const service = new PaymentService({
      store,
      wallet: async () => {
        throw new UserError("Wallet is locked. Give the human this link: https://bitdrum.xyz/?t=x");
      },
      approvalMode: "code",
      quoteTtlSecs: 300,
      codes: new ApprovalCodes(600),
      channels: [],
    });
    const g = await buildGuide(service);
    expect(g.notice).toMatch(/locked.*bitdrum\.xyz/);
    expect(g.menu.length).toBeGreaterThan(5);
  });
});
