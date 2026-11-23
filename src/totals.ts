import fs from "node:fs";
import Database from "better-sqlite3";
import { now } from "./db/index.js";
import { EVM_CHAINS } from "./wallet/evm-chains.js";
import { SWAP_VENUES, swapToken } from "./wallet/swap-pairs.js";

/**
 * Bitdrum's business totals: how many wallets there are and how much they have
 * swapped and paid out. What leaves this file is only sums and counts, so the
 * page built from it has no way to name a wallet, an address or a transaction.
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
 * How long one wallet's file may hold up a read. These reads block the server,
 * so a locked file is counted as unread rather than waited for.
 */
const READ_WAIT_MS = 100;

export type Route = "busha" | "paycrest";

/** Naira is in kobo. Tokens are in 18-decimal units, so 6- and 18-decimal chains add up exactly. */
export interface PeriodTotals {
  payouts: number;
  paidKobo: bigint;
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
  payouts: number;
  kobo: Record<Route, bigint>;
  swaps: number;
  swappedUsdt: bigint;
}

export interface Totals {
  at: number;
  wallets: number;
  periods: Record<PeriodKey, PeriodTotals>;
  routes: Record<Route, RouteTotals>;
  /** By chain id, or "other". */
  networks: Map<string, NetworkTotals>;
  /** Oldest first, ending today. */
  days: DayTotals[];
  inProgress: { payouts: number; swaps: number };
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

interface PayoutRecord {
  status: string;
  chain: string;
  min_kobo: unknown;
  created_at: unknown;
  target_kobo: unknown;
  bitdrum_fee: unknown;
  bitdrum_fee_status: unknown;
  provider: unknown;
  asset: unknown;
  asset_decimals: unknown;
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

/** Columns added after the payouts table first shipped, and what they mean on a wallet not opened since. */
const LATER_PAYOUT_COLUMNS: Readonly<Record<string, string>> = {
  target_kobo: "NULL",
  bitdrum_fee: "'0'",
  bitdrum_fee_status: "NULL",
  provider: "'busha'",
  asset: "'cNGN'",
  asset_decimals: "6",
};

/** Read-only, so SQLite may leave an empty -wal and a 32 KB -shm beside an idle wallet until it next opens. */
function readWallet(file: string): { payouts: PayoutRecord[]; swaps: SwapRecord[] } {
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: READ_WAIT_MS });
  try {
    const columns = new Set((db.pragma("table_info(naira_payouts)") as Array<{ name: string }>).map((c) => c.name));
    const later = Object.entries(LATER_PAYOUT_COLUMNS).map(([name, fallback]) => (columns.has(name) ? name : `${fallback} AS ${name}`));
    const payouts = columns.size
      ? (db
          .prepare(`SELECT status, chain, min_kobo, created_at, ${later.join(", ")} FROM naira_payouts
                    WHERE status IN ('completed', 'booking', 'sending', 'processing', 'refund_pending')`)
          .all() as PayoutRecord[])
      : [];
    const hasSwaps = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'swaps'").get() !== undefined;
    const swaps = hasSwaps
      ? (db
          .prepare(`SELECT status, chain, sell_symbol, buy_symbol, sell_units, quoted_buy_units, sold_units, bought_units, created_at
                    FROM swaps WHERE status IN ('completed', 'approving', 'swapping')`)
          .all() as SwapRecord[])
      : [];
    return { payouts, swaps };
  } finally {
    db.close();
  }
}

const wholeNumber = (value: unknown): bigint | undefined =>
  typeof value === "string" && /^\d{1,60}$/.test(value) ? BigInt(value) : undefined;

const timestamp = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

function eighteenDecimals(raw: unknown, decimals: unknown): bigint | undefined {
  const units = wholeNumber(raw);
  if (units === undefined || typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) return undefined;
  return units * 10n ** BigInt(18 - decimals);
}

/** What a finished payout delivered, and the fee Bitdrum really collected on it. */
function readPayout(r: PayoutRecord) {
  const at = timestamp(r.created_at);
  // Bitdrum records what the bank got once the provider reports it. The approved minimum stands in until then.
  const kobo = wholeNumber(r.target_kobo ?? r.min_kobo);
  if (at === undefined || kobo === undefined || (r.provider !== "busha" && r.provider !== "paycrest")) return undefined;
  let feesUsdt = 0n;
  let feesCngn = 0n;
  if (r.bitdrum_fee_status === "paid") {
    const fee = eighteenDecimals(r.bitdrum_fee, r.asset_decimals);
    if (fee === undefined) return undefined;
    if (r.asset === "USDT") feesUsdt = fee;
    else if (r.asset === "cNGN") feesCngn = fee;
    else return undefined;
  }
  return { at, route: r.provider as Route, chain: r.chain, kobo, feesUsdt, feesCngn };
}

/** A finished swap's USDT side, which every pair Bitdrum offers has. */
function readSwap(r: SwapRecord) {
  const at = timestamp(r.created_at);
  const venue = Object.hasOwn(SWAP_VENUES, r.chain) ? SWAP_VENUES[r.chain] : undefined;
  const usdt = venue && swapToken(venue, "USDT");
  if (at === undefined || !usdt) return undefined;
  const units = r.sell_symbol === "USDT" ? r.sold_units ?? r.sell_units : r.buy_symbol === "USDT" ? r.bought_units ?? r.quoted_buy_units : undefined;
  const value = eighteenDecimals(units, usdt.decimals);
  return value === undefined ? undefined : { at, chain: r.chain, usdt: value };
}

const emptyPeriod = (): PeriodTotals => ({ payouts: 0, paidKobo: 0n, swaps: 0, swappedUsdt: 0n, feesUsdt: 0n, feesCngn: 0n, newWallets: 0, connectedWallets: 0, walletsMovingMoney: 0 });
const emptyRoute = (): RouteTotals => ({ payouts: 0, paidKobo: 0n, feesUsdt: 0n, feesCngn: 0n });
const emptyNetwork = (): NetworkTotals => ({ payouts: 0, paidKobo: 0n, swaps: 0, swappedUsdt: 0n });

function emptyTotals(at: number): Totals {
  const today = nigerianDay(at);
  return {
    at,
    wallets: 0,
    periods: { day: emptyPeriod(), week: emptyPeriod(), month: emptyPeriod(), all: emptyPeriod() },
    routes: { busha: emptyRoute(), paycrest: emptyRoute() },
    networks: new Map([["bsc", emptyNetwork()], ["celo", emptyNetwork()]]),
    days: Array.from({ length: CHART_DAYS }, (_, i) => ({
      day: today - (CHART_DAYS - 1 - i),
      payouts: 0,
      kobo: { busha: 0n, paycrest: 0n },
      swaps: 0,
      swappedUsdt: 0n,
    })),
    inProgress: { payouts: 0, swaps: 0 },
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
    moved.push(p.at);
    for (const period of PERIODS) {
      if (p.at < t.at - period.secs) continue;
      const sum = t.periods[period.key];
      sum.payouts++;
      sum.paidKobo += p.kobo;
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
    for (const period of PERIODS) {
      if (s.at < t.at - period.secs) continue;
      const sum = t.periods[period.key];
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
  for (const period of PERIODS) {
    const since = t.at - period.secs;
    if (moved.some((when) => when >= since)) t.periods[period.key].walletsMovingMoney++;
  }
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
