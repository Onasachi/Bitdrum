/**
 * The private totals page. Synthetic wallets only: no real keys, funds or SDK.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { adminKeySetting } from "../src/admin.js";
import { checkEnvNames, loadConfig } from "../src/config.js";
import { Store, type NairaPayoutRow, type PaymentRow, type SwapRow } from "../src/db/index.js";
import type { Hub } from "../src/hosted.js";
import { serveHttp } from "../src/http.js";
import { addUpWallets, nigerianDay, type WalletSource } from "../src/totals.js";
import { renderTotals } from "../src/web/admin-page.js";

const AT = 1_800_000_000;
const HOUR = 3_600;
const DAY = 86_400;
const USDT = 10n ** 18n;
const KEY = "totals-key-for-tests-0123456789-abcdefXYZ";
const WALLET_TX = `0x${"d".repeat(64)}`;
const ORDER_ID = "order-that-must-not-appear";

function payout(fields: Partial<NairaPayoutRow> = {}): NairaPayoutRow {
  return {
    id: `po_${crypto.randomUUID()}`,
    chain: "bsc",
    send_units: "0",
    min_kobo: "100",
    amount_sats: 1,
    max_fee: "0",
    status: "completed",
    approval: "passkey",
    textile_id: ORDER_ID,
    target_kobo: null,
    deposit_tx: WALLET_TX,
    fee_paid: null,
    bitdrum_fee: "0",
    bitdrum_fee_status: null,
    bitdrum_fee_tx: null,
    provider: "paycrest",
    asset: "USDT",
    asset_decimals: 18,
    total_units: null,
    gas_asset: null,
    amount_usd: null,
    error: null,
    created_at: AT - HOUR,
    expires_at: AT,
    updated_at: AT,
    ...fields,
  };
}

function swap(fields: Partial<SwapRow> = {}): SwapRow {
  return {
    id: `sw_${crypto.randomUUID()}`,
    chain: "bsc",
    sell_symbol: "USDT",
    buy_symbol: "cNGN",
    sell_units: "0",
    quoted_buy_units: "0",
    min_buy_units: "0",
    textile_fee_units: "0",
    max_fee: "0",
    fee_asset: "BNB",
    fee_in: "native",
    status: "completed",
    approval: "passkey",
    rfq_id: "rfq",
    approve_tx: WALLET_TX,
    swap_tx: WALLET_TX,
    sold_units: "0",
    bought_units: "0",
    fee_paid: null,
    error: null,
    created_at: AT - HOUR,
    expires_at: AT,
    updated_at: AT,
    ...fields,
  };
}

const dirs: string[] = [];
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-totals-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

interface Paid { usd: number | null; status: PaymentRow["status"]; at?: number }

/** A payment as Bitdrum records it: the quote it came from, then the payment. */
function addPayment(store: Store, p: Paid): void {
  const at = p.at ?? AT - HOUR;
  const quote = `q_${crypto.randomUUID()}`;
  store.insertQuote({
    id: quote, payee_id: null, destination: "lnbc1synthetic", dest_type: "bolt11", amount_sats: 1_000, amount_usd: p.usd,
    currency: p.usd === null ? "sats" : "usd", fee_sats: 3, btc_usd_rate: p.usd === null ? null : 100_000, memo: null,
    payout_chain: null, payout_asset: null, payout_provider: null, payout_estimated_out: null, payout_service_fee: null, payout_fee_asset: null,
    created_at: at, expires_at: at + 300, status: "used",
  });
  const id = `p_${crypto.randomUUID()}`;
  store.insertPayment({ id, quote_id: quote, status: p.status, created_at: at });
  store.db.prepare("UPDATE payments SET sent_at = ? WHERE id = ?").run(at, id);
}

function wallet(dir: string, name: string, rows: { payments?: Paid[]; payouts?: NairaPayoutRow[]; swaps?: SwapRow[] }, dates: Partial<WalletSource> = {}): WalletSource {
  const file = path.join(dir, `${name}.db`);
  const store = new Store(file);
  for (const p of rows.payments ?? []) addPayment(store, p);
  for (const r of rows.payouts ?? []) store.insertNairaPayout(r);
  for (const r of rows.swaps ?? []) store.insertSwap(r);
  store.close();
  return { file, createdAt: AT - 60 * DAY, lastSeenAt: null, ...dates };
}

describe("adding up wallets", () => {
  it("counts only money that really moved, exactly, across 6- and 18-decimal chains", async () => {
    const dir = tempDir();
    const t = await addUpWallets([
      wallet(dir, "a", {
        payouts: [
          payout({ target_kobo: "2878120", bitdrum_fee: (49_997n * 10n ** 12n).toString(), bitdrum_fee_status: "paid" }),
          payout({ chain: "celo", asset_decimals: 6, target_kobo: "215878", bitdrum_fee: "6948", bitdrum_fee_status: "paid", created_at: AT - 3 * DAY }),
        ],
        swaps: [swap({ sold_units: (10n * USDT).toString(), bought_units: "14300000000", created_at: AT - 40 * DAY })],
      }),
      wallet(dir, "b", {
        payouts: [
          payout({ provider: "busha", asset: "cNGN", asset_decimals: 6, target_kobo: "377239", bitdrum_fee: "10000000", bitdrum_fee_status: "paid", created_at: AT - 10 * DAY }),
          // The bank was paid, but the fee never arrived, so it isn't income.
          payout({ provider: "busha", asset: "cNGN", asset_decimals: 6, target_kobo: "100000", bitdrum_fee: "10000000", bitdrum_fee_status: "unpaid", created_at: AT - 10 * DAY }),
          payout({ status: "failed", target_kobo: "999999999", bitdrum_fee: "999", bitdrum_fee_status: "paid" }),
          payout({ status: "refunded", target_kobo: "999999999" }),
          payout({ status: "expired", target_kobo: "999999999" }),
          payout({ status: "quoted", target_kobo: "999999999" }),
          payout({ status: "processing", target_kobo: "999999999" }),
        ],
        swaps: [
          swap({ chain: "celo", sell_symbol: "cNGN", buy_symbol: "USDT", sold_units: "1430000000", bought_units: "1000000", created_at: AT - 2 * DAY }),
          swap({ status: "failed", sold_units: (99n * USDT).toString() }),
          swap({ status: "quoted", sold_units: (99n * USDT).toString() }),
          swap({ status: "swapping", sold_units: (99n * USDT).toString() }),
        ],
      }),
    ], AT);
    expect(t.wallets).toBe(2);
    expect(t.periods.all).toMatchObject({
      payouts: 4,
      paidKobo: 2_878_120n + 215_878n + 377_239n + 100_000n,
      swaps: 2,
      swappedUsdt: 11n * USDT,
      feesUsdt: 56_945n * 10n ** 12n,
      feesCngn: 10n * USDT,
      walletsMovingMoney: 2,
    });
    expect(t.periods.day).toMatchObject({ payouts: 1, paidKobo: 2_878_120n, swaps: 0, walletsMovingMoney: 1 });
    expect(t.periods.week).toMatchObject({ payouts: 2, swaps: 1, swappedUsdt: USDT, walletsMovingMoney: 2 });
    expect(t.periods.month).toMatchObject({ payouts: 4, swaps: 1 });
    expect(t.inProgress).toEqual({ payments: 0, payouts: 1, swaps: 1 });
    expect(t.routes.busha).toMatchObject({ payouts: 2, paidKobo: 477_239n, feesCngn: 10n * USDT, feesUsdt: 0n });
    expect(t.routes.paycrest).toMatchObject({ payouts: 2, paidKobo: 3_093_998n, feesUsdt: 56_945n * 10n ** 12n, feesCngn: 0n });
    expect(t.networks.get("bsc")).toMatchObject({ payouts: 3, swaps: 1, swappedUsdt: 10n * USDT });
    expect(t.networks.get("celo")).toMatchObject({ payouts: 1, paidKobo: 215_878n, swaps: 1, swappedUsdt: USDT });
    expect(t).toMatchObject({ unreadWallets: 0, skippedRecords: 0 });
  });

  it("adds up the dollars sent through Bitdrum: payments that arrived and payouts that reached the bank", async () => {
    const dir = tempDir();
    const t = await addUpWallets([wallet(dir, "a", {
      payments: [
        { usd: 12.34, status: "sent" },
        { usd: null, status: "sent" },
        { usd: 3.5, status: "sent", at: AT - 3 * DAY },
        { usd: 99, status: "failed" },
        { usd: 7, status: "pending" },
        { usd: 5, status: "awaiting_confirmation" },
      ],
      payouts: [
        payout({ target_kobo: "2878120", amount_usd: 20.09 }),
        // Quoted before dollar values were recorded: Paycrest's is exact from the USDT it took.
        payout({ chain: "celo", asset_decimals: 6, target_kobo: "215878", total_units: "1526948" }),
        // ...and Busha's is converted at the rate of those days.
        payout({ provider: "busha", asset: "cNGN", asset_decimals: 6, target_kobo: "377239", send_units: "3881840000", created_at: AT - 2 * DAY }),
        payout({ status: "failed", amount_usd: 500 }),
      ],
      // A swap converts money inside the wallet, so it isn't money sent.
      swaps: [swap({ sold_units: (50n * USDT).toString() })],
    })], AT);
    expect(t.periods.all).toMatchObject({ payments: 3, paymentCents: 1_584n, payouts: 3, payoutCents: 2_009n + 153n + 270n, walletsMovingMoney: 1 });
    expect(t.periods.day).toMatchObject({ payments: 2, paymentCents: 1_234n, payouts: 2, payoutCents: 2_162n });
    expect(t).toMatchObject({ unpricedPayments: 1, estimatedPayouts: 1, skippedRecords: 0 });
    expect(t.inProgress).toMatchObject({ payments: 1, payouts: 0 });
    const today = t.days.at(-1)!;
    expect(today).toMatchObject({ payments: 2, paymentCents: 1_234n, payoutCents: 2_162n });
  });

  it("counts a swap between two tokens neither of which is USDT", async () => {
    const dir = tempDir();
    const t = await addUpWallets([wallet(dir, "a", { swaps: [swap({ chain: "celo", sell_symbol: "cNGN", buy_symbol: "G$", sold_units: "1500000000", bought_units: "13000000000000000000000" })] })], AT);
    expect(t.periods.all).toMatchObject({ swaps: 1, swappedUsdt: 0n });
    expect(t.networks.get("celo")).toMatchObject({ swaps: 1 });
    expect(t.skippedRecords).toBe(0);
  });

  it("falls back to the approved minimum when the provider never reported what the bank got", async () => {
    const dir = tempDir();
    const t = await addUpWallets([wallet(dir, "a", { payouts: [payout({ target_kobo: null, min_kobo: "142800" })] })], AT);
    expect(t.periods.all.paidKobo).toBe(142_800n);
  });

  it("puts activity on the Nigerian day it happened", async () => {
    const dir = tempDir();
    // 23:30 UTC is already 00:30 the next day in Nigeria.
    const lateUtc = Math.floor(AT / DAY) * DAY - DAY + 23 * HOUR + 30 * 60;
    const t = await addUpWallets([wallet(dir, "a", { payouts: [payout({ created_at: lateUtc, target_kobo: "5000" })] })], AT);
    expect(nigerianDay(lateUtc)).toBe(Math.floor(lateUtc / DAY) + 1);
    const day = t.days.find((d) => d.payouts > 0)!;
    expect(day.day).toBe(Math.floor(lateUtc / DAY) + 1);
    expect(t.days).toHaveLength(30);
    expect(t.days.at(-1)!.day).toBe(nigerianDay(AT));
  });

  it("counts new and connected wallets by period", async () => {
    const t = await addUpWallets([
      { file: "/nowhere/a.db", createdAt: AT - HOUR, lastSeenAt: AT - HOUR },
      { file: "/nowhere/b.db", createdAt: AT - 5 * DAY, lastSeenAt: AT - 20 * DAY },
      { file: "/nowhere/c.db", createdAt: AT - 90 * DAY, lastSeenAt: null },
      { file: "/nowhere/owner.db", createdAt: null, lastSeenAt: null },
    ], AT);
    expect(t.wallets).toBe(4);
    expect(t.periods.day).toMatchObject({ newWallets: 1, connectedWallets: 1 });
    expect(t.periods.week).toMatchObject({ newWallets: 2, connectedWallets: 1 });
    expect(t.periods.month).toMatchObject({ newWallets: 2, connectedWallets: 2 });
    expect(t.periods.all).toMatchObject({ newWallets: 4, connectedWallets: 2 });
    expect(t.unreadWallets).toBe(0);
  });

  it("reads a wallet last opened before fees, routes and swaps existed", async () => {
    const dir = tempDir();
    const file = path.join(dir, "old.db");
    const old = new Database(file);
    old.pragma("journal_mode = WAL");
    old.exec(`CREATE TABLE naira_payouts (id TEXT PRIMARY KEY, chain TEXT NOT NULL, send_units TEXT NOT NULL, min_kobo TEXT NOT NULL, amount_sats INTEGER NOT NULL,
      max_fee TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    old.prepare("INSERT INTO naira_payouts VALUES ('po_1', 'bsc', '1000000', '377239', 1, '0', 'completed', ?, ?, ?)").run(AT - DAY, AT, AT);
    old.close();
    const t = await addUpWallets([{ file, createdAt: AT - DAY, lastSeenAt: null }], AT);
    expect(t.routes.busha).toMatchObject({ payouts: 1, paidKobo: 377_239n, feesCngn: 0n });
    expect(t).toMatchObject({ unreadWallets: 0, skippedRecords: 0 });
  });

  it("keeps adding when a wallet is broken or a record makes no sense, and says so", async () => {
    const dir = tempDir();
    const broken = path.join(dir, "broken.db");
    fs.writeFileSync(broken, "this is not a database ".repeat(100));
    const t = await addUpWallets([
      { file: broken, createdAt: AT, lastSeenAt: null },
      wallet(dir, "good", {
        payouts: [
          payout({ target_kobo: "5000" }),
          payout({ target_kobo: "not-a-number" }),
          payout({ target_kobo: "6000", bitdrum_fee: "1", bitdrum_fee_status: "paid", asset_decimals: 40 }),
          payout({ target_kobo: "7000", bitdrum_fee: "1", bitdrum_fee_status: "paid", asset: "DOGE" }),
          payout({ target_kobo: "8000", provider: "someone" as NairaPayoutRow["provider"] }),
        ],
        swaps: [swap({ chain: "__proto__", sold_units: "1" }), swap({ sold_units: "-5" })],
      }),
    ], AT);
    expect(t.wallets).toBe(2);
    expect(t.unreadWallets).toBe(1);
    expect(t.skippedRecords).toBe(6);
    expect(t.periods.all).toMatchObject({ payouts: 1, paidKobo: 5_000n, swaps: 0 });
  });

  it("never changes a wallet's records, even beside its live connection", async () => {
    const dir = tempDir();
    const source = wallet(dir, "a", { payouts: [payout({ target_kobo: "5000" })], swaps: [swap({ sold_units: USDT.toString() })] });
    const dump = (db: Database.Database) => JSON.stringify([db.prepare("SELECT * FROM naira_payouts").all(), db.prepare("SELECT * FROM swaps").all()]);
    const hash = () => crypto.createHash("sha256").update(fs.readFileSync(source.file)).digest("hex");
    const before = hash();
    await addUpWallets([source], AT);
    expect(hash()).toBe(before);

    const live = new Store(source.file);
    const rows = dump(live.db);
    const during = await addUpWallets([source], AT);
    expect(during.periods.all.payouts).toBe(1);
    live.insertNairaPayout(payout({ target_kobo: "6000" }));
    expect((await addUpWallets([source], AT)).periods.all.paidKobo).toBe(11_000n);
    live.db.prepare("DELETE FROM naira_payouts WHERE target_kobo = '6000'").run();
    expect(dump(live.db)).toBe(rows);
    live.close();
  });
});

/** A Remesso payment as Bitdrum records it, with only the columns the totals read set to something meaningful. */
function addRemesso(store: Store, f: { status: string; paid: bigint; got: bigint; at: number; request?: string; invoice?: string; agent?: string }): void {
  store.db.prepare(`INSERT INTO remesso_schedules (id, recipient, token, amount_units, receive_units, fee_bps, interval_secs, runs, first_run_at, total_units,
      fee_in, fee_asset, approve_max_fee, create_max_fee, amount_usd, status, request_id, invoice_id, to_agent_id, created_at, expires_at, updated_at, finished_at)
    VALUES (?, '0xrecipient', 'USDT', ?, ?, 25, 3600, 1, 0, ?, 'usdt', 'USDT', '0', '0', 1, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(`rs_${crypto.randomUUID()}`, f.paid.toString(), f.got.toString(), f.paid.toString(), f.status, f.request ?? null, f.invoice ?? null, f.agent ?? null,
      f.at - 60, f.at + 300, f.at, f.status === "paid" ? f.at : null);
}

describe("Remesso totals", () => {
  it("counts paid Remesso and x402 payments by kind and period, and registered agent IDs", async () => {
    const dir = tempDir();
    const file = path.join(dir, "w.db");
    const store = new Store(file);
    addRemesso(store, { status: "paid", paid: 1_002_500n, got: 1_000_000n, at: AT - HOUR });
    addRemesso(store, { status: "paid", paid: 2_005_000n, got: 2_000_000n, at: AT - 3 * DAY, agent: "42" });
    addRemesso(store, { status: "paid", paid: 501_250n, got: 500_000n, at: AT - 40 * DAY, request: "rq_1", invoice: "inv_1" });
    addRemesso(store, { status: "running", paid: 9_000_000n, got: 9_000_000n, at: AT - HOUR });
    addRemesso(store, { status: "failed", paid: 9_000_000n, got: 9_000_000n, at: AT - HOUR });
    store.db.prepare(`INSERT INTO x402_payments (id, url, method, version, requirement, pay_to, amount_units, timeout_secs, amount_sats, amount_usd, status, created_at, expires_at, updated_at, finished_at)
      VALUES ('x_1', 'https://service.test', 'GET', 2, '{}', '0xservice', '1000', 60, 1, 0.001, 'paid', ?, ?, ?, ?)`).run(AT - HOUR, AT, AT - HOUR, AT - HOUR);
    store.db.prepare(`INSERT INTO agent_ids (id, wallet, name, accepts, agent_uri, fee_in, fee_asset, max_fee, status, agent_id, created_at, expires_at, updated_at)
      VALUES ('ai_1', '0xwallet', 'Test', '[]', 'data:', 'usdt', 'USDT', '0', 'registered', '7', ?, ?, ?)`).run(AT - 3 * DAY, AT, AT - 3 * DAY);
    store.close();
    const t = await addUpWallets([{ file, createdAt: AT - 60 * DAY, lastSeenAt: null }], AT);
    const r = t.remesso;
    expect(r.periods.day).toMatchObject({ payments: 2, receivedUnits: 1_001_000n, feeUnits: 2_500n, wallets: 1, agentIds: 0 });
    expect(r.periods.week).toMatchObject({ payments: 3, receivedUnits: 3_001_000n, agentIds: 1 });
    expect(r.periods.all).toMatchObject({ payments: 4, receivedUnits: 3_501_000n, feeUnits: 8_750n, wallets: 1, agentIds: 1 });
    expect(r.kinds.direct.payments).toBe(1);
    expect(r.kinds.agent).toEqual({ payments: 1, receivedUnits: 2_000_000n });
    expect(r.kinds.invoice.payments).toBe(1);
    expect(r.kinds.request.payments).toBe(0);
    expect(r.kinds.x402.payments).toBe(1);
    expect(r.inProgress).toBe(1);
    // In what the headline adds up, as Remesso payments rather than Lightning ones.
    expect(t.periods.all.payments).toBe(0);
    expect(t.periods.all).toMatchObject({ remessoPayments: 4, remessoUnits: 3_501_000n, walletsMovingMoney: 1 });
    expect(t.periods.day.remessoPayments).toBe(2);
    const html = renderTotals(t);
    expect(html).toContain('<h2 id="remesso">Remesso</h2>');
    expect(html).toContain("$3.50");
    expect(html).toContain("4 Remesso payments");
    expect(html).toContain("$0.0088");
    expect(html).not.toContain("0xrecipient");
    expect(html).not.toContain("service.test");
  });
});

describe("the key for the totals page", () => {
  it("accepts a long random key", () => {
    const warn = vi.fn();
    expect(adminKeySetting(` ${KEY} `, warn)).toBe(KEY);
    expect(adminKeySetting(crypto.randomBytes(32).toString("hex"), warn)).toHaveLength(64);
    expect(warn).not.toHaveBeenCalled();
  });

  it("turns the page off for a weak key instead of stopping the server", () => {
    for (const bad of ["short", "a".repeat(40), "has spaces in it which are not allowed here", `${KEY}!`]) {
      const warn = vi.fn();
      expect(adminKeySetting(bad, warn)).toBeUndefined();
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0]![0]).not.toContain(bad);
    }
    const warn = vi.fn();
    expect(adminKeySetting(undefined, warn)).toBeUndefined();
    expect(adminKeySetting("  ", warn)).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it("is a setting the server recognises, because an unknown one stops it at startup", () => {
    expect(() => checkEnvNames({ BITDRUM_ADMIN_KEY: KEY })).not.toThrow();
  });
});

describe("the /admin page", () => {
  let home: string;
  let server: http.Server;
  let hub: Hub;
  let base = "";
  const userId = "u_totals_test_user";
  const basic = (password: string, name = "admin") => ({ Authorization: `Basic ${Buffer.from(`${name}:${password}`).toString("base64")}` });

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-admin-"));
    ({ server, hub } = await serveHttp(loadConfig({ BITDRUM_HOME: home, BITDRUM_WALLET: "fake" }), {
      port: 0,
      origin: "https://bitdrum.example",
      maxActive: 5,
      idleMs: 60_000,
      adminKey: KEY,
    }));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    hub.registry.create(userId, "credential-for-totals-test");
    const dir = path.join(home, "regtest", "users", userId);
    fs.mkdirSync(dir, { recursive: true });
    const store = new Store(path.join(dir, "lightpay.db"));
    const at = Math.floor(Date.now() / 1000) - HOUR;
    store.insertNairaPayout(payout({ target_kobo: "2878120", bitdrum_fee: (49_997n * 10n ** 12n).toString(), bitdrum_fee_status: "paid", bitdrum_fee_tx: WALLET_TX, created_at: at }));
    store.insertSwap(swap({ sold_units: (10n * USDT).toString(), created_at: at, error: "<script>alert(1)</script>" }));
    addPayment(store, { usd: 5, status: "sent", at });
    store.close();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await hub.shutdown();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("asks for the key, and refuses anything else", async () => {
    for (const headers of [{}, basic("wrong-key"), basic(KEY.slice(0, -1)), { Authorization: `Bearer ${KEY}` }, { Authorization: "Basic !!!" }, { Authorization: `Basic ${Buffer.from(KEY).toString("base64")}` }]) {
      const res = await fetch(`${base}/admin/`, { headers });
      const html = await res.text();
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain('Basic realm="Bitdrum totals"');
      expect(res.headers.get("x-robots-tag")).toContain("noindex");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(html).not.toContain("Paid to banks");
    }
  });

  it("doesn't take the key from the address", async () => {
    expect((await fetch(`${base}/admin/?key=${KEY}`)).status).toBe(401);
    expect((await fetch(`${base}/admin/?password=${KEY}&token=${KEY}`)).status).toBe(401);
  });

  it("shows the totals with the right key, on a locked-down page", async () => {
    const res = await fetch(`${base}/admin/`, { headers: basic(KEY) });
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-robots-tag")).toContain("noindex");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toContain("script-src 'none'");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(html).not.toContain("<script");
    expect(html).toContain("₦28,781");
    expect(html).toContain("10.00 USDT");
    expect(html).toContain("0.05 USDT");
    expect(html).toContain("Sent through Bitdrum");
    // A $5 payment, plus a payout whose USDT amount was zero in this made-up record.
    expect(html).toMatch(/<p class="value">\$5\.00<\/p>/);
  });

  it("asks for the key only from /admin/, so a browser won't send it to the rest of Bitdrum", async () => {
    const res = await fetch(`${base}/admin?key=${KEY}`, { redirect: "manual" });
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("/admin/");
    expect(res.headers.get("www-authenticate")).toBeNull();
  });

  it("names no wallet, address, transaction or order, and never repeats the key", async () => {
    const html = await (await fetch(`${base}/admin/`, { headers: basic(KEY) })).text();
    for (const secret of [userId, WALLET_TX, ORDER_ID, "credential-for-totals-test", "po_", "sw_", "alert(1)", KEY, home]) expect(html).not.toContain(secret);
    expect(html).not.toMatch(/0x[0-9a-fA-F]{8,}/);
  });

  it("accepts any user name, since only the key is secret", async () => {
    expect((await fetch(`${base}/admin/`, { headers: basic(KEY, "someone") })).status).toBe(200);
    expect((await fetch(`${base}/admin/`, { headers: basic(KEY, "") })).status).toBe(200);
  });

  it("only allows viewing", async () => {
    expect((await fetch(`${base}/admin/`, { method: "HEAD", headers: basic(KEY) })).status).toBe(200);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const res = await fetch(`${base}/admin/`, { method, headers: basic(KEY) });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
    }
  });

  it("doesn't re-read every wallet on each reload", async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const spy = vi.spyOn(hub, "walletRecords");
    await Promise.all([1, 2, 3, 4].map(() => fetch(`${base}/admin/`, { headers: basic(KEY) })));
    expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
    spy.mockRestore();
  });

  it("states the totals in the privacy policy", async () => {
    const html = await (await fetch(`${base}/privacy`)).text();
    expect(html).toContain("Business totals");
    expect(html).toContain("Legitimate interests: running and improving the service.");
    expect(html).toContain("We don't save the totals.");
    expect(html).not.toContain("we don't use ads, analytics or tracking");
  });
});

describe("with no key set", () => {
  it("has no /admin page at all", async () => {
    const home = tempDir();
    const { server, hub } = await serveHttp(loadConfig({ BITDRUM_HOME: home, BITDRUM_WALLET: "fake" }), { port: 0, origin: "https://bitdrum.example", maxActive: 5, idleMs: 60_000 });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    for (const p of ["/admin", "/admin/"]) {
      const res = await fetch(`${base}${p}`, { redirect: "manual", headers: { Authorization: `Basic ${Buffer.from(`admin:${KEY}`).toString("base64")}` } });
      expect(res.status).toBe(404);
      expect(res.headers.get("www-authenticate")).toBeNull();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await hub.shutdown();
  });
});
