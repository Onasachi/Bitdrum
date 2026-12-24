import fs from "node:fs";
import Database from "better-sqlite3";
import { now } from "./db/index.js";
import { EVM_CHAINS } from "./wallet/evm-chains.js";
import { SWAP_VENUES, swapToken } from "./wallet/swap-pairs.js";

/**
 * Bitdrum's business totals: how many wallets there are, how much they sent
 * and how much they swapped and paid out. What leaves this file is only sums
 * and counts, so the page built from it has no way to name a wallet, an
 * address or a transaction.
 *
 * Each wallet's records are opened read-only, one at a time. That needs no
 * passkey, opens no wallet, and a bug here can't change a payment record.
 */

export const PERIODS = [
  { key: "day", label: "24 hours", secs: 86_400 },
  { key: "week", label: "7 days", secs: 7 * 86_400 },
  { key: "month", label: "30 days", secs: 30 * 86_400 },
  { key: "all", label: "All time", secs: Infinity },
] as const;
export type PeriodKey = (typeof PERIODS)[number]["key"];

/** Days the charts cover, ending today. */
export const CHART_DAYS = 30;

const DAY_SECS = 86_400;
/** Nigeria is on UTC+1 all year, so its days need no time zone table. */
const NIGERIA_OFFSET_SECS = 3_600;
/** Days since 1970, on Nigerian time. */
export const nigerianDay = (t: number) => Math.floor((t + NIGERIA_OFFSET_SECS) / DAY_SECS);

/**
 * Busha payouts quoted before 24 November 2026 have no recorded dollar value.
 * The Naira traded at about ₦1,440 per dollar in the days they ran.
 */
export const OLD_BUSHA_NAIRA_PER_USD = 1_440n;

/**
 * How long one wallet's file may hold up a read. These reads block the server,
 * so a locked file is counted as unread rather than waited for.
 */
const READ_WAIT_MS = 100;

export type Route = "busha" | "paycrest";

/**
 * Naira is in kobo and dollars in cents. Tokens are in 18-decimal units, so
 * 6- and 18-decimal chains add up exactly.
 */
export interface PeriodTotals {
  payments: number;
  paymentCents: bigint;
  /** Remesso and x402 payments, and what their recipients got in 6-decimal stablecoin units. */
  remessoPayments: number;
  remessoUnits: bigint;
  payouts: number;
  paidKobo: bigint;
  payoutCents: bigint;
  swaps: number;
  swappedUsdt: bigint;
  feesUsdt: bigint;
  feesCngn: bigint;
  newWallets: number;
  connectedWallets: number;
  walletsMovingMoney: number;
}

export interface RouteTotals {
  payouts: number;
  paidKobo: bigint;
  feesUsdt: bigint;
  feesCngn: bigint;
}

export interface NetworkTotals {
  payouts: number;
  paidKobo: bigint;
  swaps: number;
  swappedUsdt: bigint;
}

export interface DayTotals {
  day: number;
  payments: number;
  paymentCents: bigint;
  remessoPayments: number;
  remessoUnits: bigint;
  payouts: number;
  payoutCents: bigint;
  kobo: Record<Route, bigint>;
  swaps: number;
  swappedUsdt: bigint;
}

/** How a Remesso payment came about. An x402 price is paid in USDT straight to the service, with no Remesso fee. */
export const REMESSO_KINDS = ["direct", "request", "invoice", "agent", "x402"] as const;
export type RemessoKind = (typeof REMESSO_KINDS)[number];

export interface RemessoPeriod {
  payments: number;
  /** What recipients got, in 6-decimal stablecoin units: dollars one to one. */
  receivedUnits: bigint;
  /** Remesso's 0.25%, paid by the payer on top, in the same units. */
  feeUnits: bigint;
  /** Wallets that paid at least one in the period. */
  wallets: number;
  /** Agent IDs registered on Celo in the period. */
  agentIds: number;
}

export interface RemessoTotals {
  periods: Record<PeriodKey, RemessoPeriod>;
  kinds: Record<RemessoKind, { payments: number; receivedUnits: bigint }>;
  inProgress: number;
}

export interface Totals {
  at: number;
  /** Remesso payments sent from Bitdrum wallets, in more detail than the periods give. */
  remesso: RemessoTotals;
  wallets: number;
  periods: Record<PeriodKey, PeriodTotals>;
  routes: Record<Route, RouteTotals>;
  /** By chain id, or "other". */
  networks: Map<string, NetworkTotals>;
  /** Oldest first, ending today. */
  days: DayTotals[];
  inProgress: { payments: number; payouts: number; swaps: number };
  /** Delivered payments with no dollar price recorded: counted, but not in the dollar total. */
  unpricedPayments: number;
  /** Busha payouts valued at OLD_BUSHA_NAIRA_PER_USD, because they predate recording a dollar value. */
  estimatedPayouts: number;
  /** Wallets whose file couldn't be read: the totals leave them out. */
  unreadWallets: number;
  /** Finished records whose stored values made no sense: the totals leave them out. */
  skippedRecords: number;
}

/** Where one wallet's records are, and when its account was created and last connected. */
export interface WalletSource {
  file: string;
  createdAt: number | null;
  lastSeenAt: number | null;
}

interface PaymentRecord {
  status: string;
  amount_usd: unknown;
  at: unknown;
}

interface PayoutRecord {
  status: string;
  chain: string;
  send_units: unknown;
  min_kobo: unknown;
  created_at: unknown;
  target_kobo: unknown;
  bitdrum_fee: unknown;
  bitdrum_fee_status: unknown;
  provider: unknown;
  asset: unknown;
  asset_decimals: unknown;
  total_units: unknown;
  amount_usd: unknown;
}

interface SwapRecord {
  status: string;
  chain: string;
  sell_symbol: unknown;
  buy_symbol: unknown;
  sell_units: unknown;
  quoted_buy_units: unknown;
  sold_units: unknown;
  bought_units: unknown;
  created_at: unknown;
}

interface RemessoRecord {
  status: string;
  amount_units: unknown;
  receive_units: unknown;
  request_id: unknown;
  invoice_id: unknown;
  to_agent_id: unknown;
  at: unknown;
}

interface X402Record {
  status: string;
  amount_units: unknown;
  at: unknown;
}

interface AgentIdRecord {
  at: unknown;
}

/** Remesso payments still on their way: approved, and some step not yet settled on Celo. */
const REMESSO_MOVING = ["approving", "creating", "linking", "allowing", "running", "cancelling"];

/** Columns added after the payouts table first shipped, and what they mean on a wallet not opened since. */
const LATER_PAYOUT_COLUMNS: Readonly<Record<string, string>> = {
  target_kobo: "NULL",
  bitdrum_fee: "'0'",
  bitdrum_fee_status: "NULL",
  provider: "'busha'",
  asset: "'cNGN'",
  asset_decimals: "6",
  total_units: "NULL",
  amount_usd: "NULL",
};

/** Read-only, so SQLite may leave an empty -wal and a 32 KB -shm beside an idle wallet until it next opens. */
function readWallet(file: string): { payments: PaymentRecord[]; payouts: PayoutRecord[]; swaps: SwapRecord[]; remesso: RemessoRecord[]; x402: X402Record[]; agentIds: AgentIdRecord[] } {
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: READ_WAIT_MS });
  try {
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name));
    const payments = tables.has("payments") && tables.has("quotes")
      ? (db
          .prepare(`SELECT p.status AS status, q.amount_usd AS amount_usd, COALESCE(p.sent_at, p.created_at) AS at
                    FROM payments p JOIN quotes q ON q.id = p.quote_id WHERE p.status IN ('sent', 'sending', 'pending')`)
          .all() as PaymentRecord[])
      : [];
    let payouts: PayoutRecord[] = [];
    if (tables.has("naira_payouts")) {
      const columns = new Set((db.pragma("table_info(naira_payouts)") as Array<{ name: string }>).map((c) => c.name));
      const later = Object.entries(LATER_PAYOUT_COLUMNS).map(([name, fallback]) => (columns.has(name) ? name : `${fallback} AS ${name}`));
      payouts = db
        .prepare(`SELECT status, chain, send_units, min_kobo, created_at, ${later.join(", ")} FROM naira_payouts
                  WHERE status IN ('completed', 'booking', 'sending', 'processing', 'refund_pending')`)
        .all() as PayoutRecord[];
    }
    const swaps = tables.has("swaps")
      ? (db
          .prepare(`SELECT status, chain, sell_symbol, buy_symbol, sell_units, quoted_buy_units, sold_units, bought_units, created_at
                    FROM swaps WHERE status IN ('completed', 'approving', 'swapping')`)
          .all() as SwapRecord[])
      : [];
    let remesso: RemessoRecord[] = [];
    if (tables.has("remesso_schedules")) {
      const columns = new Set((db.pragma("table_info(remesso_schedules)") as Array<{ name: string }>).map((c) => c.name));
      const agent = columns.has("to_agent_id") ? "to_agent_id" : "NULL AS to_agent_id";
      // "active" is a recurring schedule from before Remesso stopped running them: it paid when it was made.
      remesso = db
        .prepare(`SELECT status, amount_units, receive_units, request_id, invoice_id, ${agent}, COALESCE(finished_at, updated_at) AS at FROM remesso_schedules
                  WHERE status IN ('paid', 'active', ${REMESSO_MOVING.map((m) => `'${m}'`).join(", ")})`)
        .all() as RemessoRecord[];
    }
    const x402 = tables.has("x402_payments")
      ? (db.prepare("SELECT status, amount_units, COALESCE(finished_at, updated_at) AS at FROM x402_payments WHERE status IN ('paid', 'paying')").all() as X402Record[])
      : [];
    const agentIds = tables.has("agent_ids")
      ? (db.prepare("SELECT updated_at AS at FROM agent_ids WHERE status = 'registered'").all() as AgentIdRecord[])
      : [];
    return { payments, payouts, swaps, remesso, x402, agentIds };
  } finally {
    db.close();
  }
}

const wholeNumber = (value: unknown): bigint | undefined =>
  typeof value === "string" && /^\d{1,60}$/.test(value) ? BigInt(value) : undefined;

const timestamp = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

/** A stored dollar amount in cents. */
const cents = (usd: unknown): bigint | undefined =>
  typeof usd === "number" && Number.isFinite(usd) && usd >= 0 && usd < 1e12 ? BigInt(Math.round(usd * 100)) : undefined;

function eighteenDecimals(raw: unknown, decimals: unknown): bigint | undefined {
  const units = wholeNumber(raw);
  if (units === undefined || typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) return undefined;
  return units * 10n ** BigInt(18 - decimals);
}

const ONE = 10n ** 18n;

/** A payout's dollar value: as quoted, or worked out for payouts quoted before that was recorded. */
function payoutValue(r: PayoutRecord): { cents: bigint; estimated: boolean } | undefined {
  if (r.amount_usd !== null) {
    const recorded = cents(r.amount_usd);
    return recorded === undefined ? undefined : { cents: recorded, estimated: false };
  }
  if (r.asset === "USDT") {
    // What the wallet paid for the order, Paycrest's and Bitdrum's fees included, as quoting records it now.
    const value = eighteenDecimals(r.total_units ?? r.send_units, r.asset_decimals);
    return value === undefined ? undefined : { cents: (value * 100n + ONE / 2n) / ONE, estimated: false };
  }
  if (r.asset === "cNGN") {
    const sent = eighteenDecimals(r.send_units, r.asset_decimals);
    const fee = eighteenDecimals(r.bitdrum_fee, r.asset_decimals);
    if (sent === undefined || fee === undefined) return undefined;
    // cNGN tracks the Naira one to one.
    const per = ONE * OLD_BUSHA_NAIRA_PER_USD;
    return { cents: ((sent + fee) * 100n + per / 2n) / per, estimated: true };
  }
  return undefined;
}

/** What a finished payout delivered, its dollar value, and the fee Bitdrum really collected on it. */
function readPayout(r: PayoutRecord) {
  const at = timestamp(r.created_at);
  // Bitdrum records what the bank got once the provider reports it. The approved minimum stands in until then.
  const kobo = wholeNumber(r.target_kobo ?? r.min_kobo);
  const value = payoutValue(r);
  if (at === undefined || kobo === undefined || !value || (r.provider !== "busha" && r.provider !== "paycrest")) return undefined;
  let feesUsdt = 0n;
  let feesCngn = 0n;
  if (r.bitdrum_fee_status === "paid") {
    const fee = eighteenDecimals(r.bitdrum_fee, r.asset_decimals);
    if (fee === undefined) return undefined;
    if (r.asset === "USDT") feesUsdt = fee;
    else if (r.asset === "cNGN") feesCngn = fee;
    else return undefined;
  }
  return { at, route: r.provider as Route, chain: r.chain, kobo, cents: value.cents, estimated: value.estimated, feesUsdt, feesCngn };
}

/** A finished swap and its USDT side. A pair without USDT, such as cNGN and G$, counts with none. */
function readSwap(r: SwapRecord) {
  const at = timestamp(r.created_at);
  const venue = Object.hasOwn(SWAP_VENUES, r.chain) ? SWAP_VENUES[r.chain] : undefined;
  const usdt = venue && swapToken(venue, "USDT");
  if (at === undefined || !usdt) return undefined;
  const units = r.sell_symbol === "USDT" ? r.sold_units ?? r.sell_units : r.buy_symbol === "USDT" ? r.bought_units ?? r.quoted_buy_units : null;
  if (units === null) return { at, chain: r.chain, usdt: 0n };
  const value = eighteenDecimals(units, usdt.decimals);
  return value === undefined ? undefined : { at, chain: r.chain, usdt: value };
}

function readRemesso(r: RemessoRecord): { at: number; kind: RemessoKind; receivedUnits: bigint; feeUnits: bigint } | undefined {
  const at = timestamp(r.at);
  const paid = wholeNumber(r.amount_units);
  const received = wholeNumber(r.receive_units);
  if (at === undefined || paid === undefined || received === undefined || received > paid) return undefined;
  const kind: RemessoKind = r.to_agent_id ? "agent" : r.invoice_id ? "invoice" : r.request_id ? "request" : "direct";
  return { at, kind, receivedUnits: received, feeUnits: paid - received };
}

const emptyRemessoPeriod = (): RemessoPeriod => ({ payments: 0, receivedUnits: 0n, feeUnits: 0n, wallets: 0, agentIds: 0 });

const emptyPeriod = (): PeriodTotals => ({
  payments: 0, paymentCents: 0n, remessoPayments: 0, remessoUnits: 0n, payouts: 0, paidKobo: 0n, payoutCents: 0n, swaps: 0, swappedUsdt: 0n,
  feesUsdt: 0n, feesCngn: 0n, newWallets: 0, connectedWallets: 0, walletsMovingMoney: 0,
});
const emptyRoute = (): RouteTotals => ({ payouts: 0, paidKobo: 0n, feesUsdt: 0n, feesCngn: 0n });
const emptyNetwork = (): NetworkTotals => ({ payouts: 0, paidKobo: 0n, swaps: 0, swappedUsdt: 0n });

function emptyTotals(at: number): Totals {
  const today = nigerianDay(at);
  return {
    at,
    remesso: {
      periods: { day: emptyRemessoPeriod(), week: emptyRemessoPeriod(), month: emptyRemessoPeriod(), all: emptyRemessoPeriod() },
      kinds: Object.fromEntries(REMESSO_KINDS.map((k) => [k, { payments: 0, receivedUnits: 0n }])) as RemessoTotals["kinds"],
      inProgress: 0,
    },
    wallets: 0,
    periods: { day: emptyPeriod(), week: emptyPeriod(), month: emptyPeriod(), all: emptyPeriod() },
    routes: { busha: emptyRoute(), paycrest: emptyRoute() },
    networks: new Map([["bsc", emptyNetwork()], ["celo", emptyNetwork()]]),
    days: Array.from({ length: CHART_DAYS }, (_, i) => ({
      day: today - (CHART_DAYS - 1 - i),
      payments: 0,
      paymentCents: 0n,
      remessoPayments: 0,
      remessoUnits: 0n,
      payouts: 0,
      payoutCents: 0n,
      kobo: { busha: 0n, paycrest: 0n },
      swaps: 0,
      swappedUsdt: 0n,
    })),
    inProgress: { payments: 0, payouts: 0, swaps: 0 },
    unpricedPayments: 0,
    estimatedPayouts: 0,
    unreadWallets: 0,
    skippedRecords: 0,
  };
}

function networkOf(t: Totals, chain: string): NetworkTotals {
  const id = Object.hasOwn(EVM_CHAINS, chain) ? chain : "other";
  let entry = t.networks.get(id);
  if (!entry) t.networks.set(id, (entry = emptyNetwork()));
  return entry;
}

const dayOf = (t: Totals, at: number): DayTotals | undefined => t.days[nigerianDay(at) - t.days[0]!.day];

/** The periods a moment falls in. */
const periodsAt = (t: Totals, at: number) => PERIODS.filter((p) => at >= t.at - p.secs).map((p) => t.periods[p.key]);

function addAccount(t: Totals, wallet: WalletSource): void {
  t.wallets++;
  for (const period of PERIODS) {
    const since = t.at - period.secs;
    // A wallet with no recorded start predates accounts, so it only counts as new in "All time".
    if ((wallet.createdAt ?? 0) >= since) t.periods[period.key].newWallets++;
    if (wallet.lastSeenAt !== null && wallet.lastSeenAt >= since) t.periods[period.key].connectedWallets++;
  }
}

function addRecords(t: Totals, records: ReturnType<typeof readWallet>): void {
  const moved: number[] = [];
  for (const r of records.payments) {
    if (r.status !== "sent") {
      t.inProgress.payments++;
      continue;
    }
    const at = timestamp(r.at);
    const value = cents(r.amount_usd);
    if (at === undefined || (r.amount_usd !== null && value === undefined)) {
      t.skippedRecords++;
      continue;
    }
    // A payment in sats made while no Bitcoin price was available has no dollar value.
    if (value === undefined) t.unpricedPayments++;
    moved.push(at);
    for (const sum of periodsAt(t, at)) {
      sum.payments++;
      sum.paymentCents += value ?? 0n;
    }
    const day = dayOf(t, at);
    if (day) {
      day.payments++;
      day.paymentCents += value ?? 0n;
    }
  }
  for (const r of records.payouts) {
    if (r.status !== "completed") {
      t.inProgress.payouts++;
      continue;
    }
    const p = readPayout(r);
    if (!p) {
      t.skippedRecords++;
      continue;
    }
    if (p.estimated) t.estimatedPayouts++;
    moved.push(p.at);
    for (const sum of periodsAt(t, p.at)) {
      sum.payouts++;
      sum.paidKobo += p.kobo;
      sum.payoutCents += p.cents;
      sum.feesUsdt += p.feesUsdt;
      sum.feesCngn += p.feesCngn;
    }
    const route = t.routes[p.route];
    route.payouts++;
    route.paidKobo += p.kobo;
    route.feesUsdt += p.feesUsdt;
    route.feesCngn += p.feesCngn;
    const network = networkOf(t, p.chain);
    network.payouts++;
    network.paidKobo += p.kobo;
    const day = dayOf(t, p.at);
    if (day) {
      day.payouts++;
      day.payoutCents += p.cents;
      day.kobo[p.route] += p.kobo;
    }
  }
  for (const r of records.swaps) {
    if (r.status !== "completed") {
      t.inProgress.swaps++;
      continue;
    }
    const s = readSwap(r);
    if (!s) {
      t.skippedRecords++;
      continue;
    }
    moved.push(s.at);
    for (const sum of periodsAt(t, s.at)) {
      sum.swaps++;
      sum.swappedUsdt += s.usdt;
    }
    const network = networkOf(t, s.chain);
    network.swaps++;
    network.swappedUsdt += s.usdt;
    const day = dayOf(t, s.at);
    if (day) {
      day.swaps++;
      day.swappedUsdt += s.usdt;
    }
  }
  addRemesso(t, records, moved);
  for (const period of PERIODS) {
    const since = t.at - period.secs;
    if (moved.some((when) => when >= since)) t.periods[period.key].walletsMovingMoney++;
  }
}

function addRemesso(t: Totals, records: ReturnType<typeof readWallet>, moved: number[]): void {
  const rem = t.remesso;
  const paidAt: number[] = [];
  const add = (at: number, kind: RemessoKind, receivedUnits: bigint, feeUnits: bigint) => {
    paidAt.push(at);
    moved.push(at);
    for (const p of PERIODS) {
      if (at < t.at - p.secs) continue;
      const sum = rem.periods[p.key];
      sum.payments++;
      sum.receivedUnits += receivedUnits;
      sum.feeUnits += feeUnits;
      t.periods[p.key].remessoPayments++;
      t.periods[p.key].remessoUnits += receivedUnits;
    }
    const day = dayOf(t, at);
    if (day) {
      day.remessoPayments++;
      day.remessoUnits += receivedUnits;
    }
    rem.kinds[kind].payments++;
    rem.kinds[kind].receivedUnits += receivedUnits;
  };
  for (const r of records.remesso) {
    if (r.status !== "paid" && r.status !== "active") {
      rem.inProgress++;
      continue;
    }
    const p = readRemesso(r);
    if (!p) {
      t.skippedRecords++;
      continue;
    }
    add(p.at, p.kind, p.receivedUnits, p.feeUnits);
  }
  for (const r of records.x402) {
    if (r.status !== "paid") {
      rem.inProgress++;
      continue;
    }
    const at = timestamp(r.at);
    const units = wholeNumber(r.amount_units);
    if (at === undefined || units === undefined) {
      t.skippedRecords++;
      continue;
    }
    add(at, "x402", units, 0n);
  }
  for (const r of records.agentIds) {
    const at = timestamp(r.at);
    if (at === undefined) {
      t.skippedRecords++;
      continue;
    }
    for (const p of PERIODS) if (at >= t.at - p.secs) rem.periods[p.key].agentIds++;
  }
  for (const p of PERIODS) if (paidAt.some((at) => at >= t.at - p.secs)) rem.periods[p.key].wallets++;
}

/** Adds up every wallet. A wallet that can't be read is counted as unread, and the rest still add up. */
export async function addUpWallets(wallets: Iterable<WalletSource>, at = now()): Promise<Totals> {
  const totals = emptyTotals(at);
  for (const wallet of wallets) {
    addAccount(totals, wallet);
    if (fs.existsSync(wallet.file)) {
      try {
        addRecords(totals, readWallet(wallet.file));
      } catch {
        totals.unreadWallets++;
      }
    }
    // Reads are synchronous: let payments and passkey prompts run between wallets.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return totals;
}
