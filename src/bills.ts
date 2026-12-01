import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import Database from "better-sqlite3";
import { computeAddress, getAddress } from "ethers";
import type { AppConfig, BillsConfig, Network } from "./config.js";
import { now, type BillOrderStatus, type BillRow, type Store } from "./db/index.js";
import { UserError, errorMessage } from "./errors.js";
import { BILL_MAX_NAIRA, BILL_MIN_NAIRA } from "./policy.js";
import { fmtToken } from "./units.js";
import { EVM_CHAINS } from "./wallet/evm-chains.js";
import { EvmUsdt, keySigner, unitsToNumber, type EvmSendStatus } from "./wallet/evm.js";
import {
  ACCOUNT_KIND,
  FalconPayError,
  billReference,
  findService,
  parseBillReference,
  sharedFalconPay,
  verifyFalconPaySignature,
  type BillCustomer,
  type BillPlan,
  type BillProduct,
  type BillService,
  type BillStatus,
  type FalconPayApi,
  type PayOutcome,
} from "./wallet/falconpay.js";
import { cappedJson } from "./wallet/market.js";

/**
 * Bills that Cracked Studios pays for USDT, through FalconPay: airtime, data
 * bundles, TV subscriptions and electricity.
 *
 * The user's USDT goes first, from their wallet to Cracked Studios' bills
 * wallet, after they approve the account, the provider and the price. Only
 * once that payment has arrived does this desk pay the bill, from the
 * company's own FalconPay balance. If FalconPay declines or can't deliver,
 * the desk sends the same USDT back from the bills wallet. That is the order
 * Cracked Studios gave FalconPay in its KYB (2026-11-28): customers pay in
 * full before anything is bought, and nothing is bought without a paid,
 * approved order.
 *
 * The desk serves every wallet on the server. It reads and writes each user's
 * own records (`bill_orders`) without opening their wallet, so an order
 * finishes even after its wallet has closed: a check every minute takes each
 * open order as far as it can go, and FalconPay's events prompt the same
 * check. What an event says is never trusted: the desk asks FalconPay.
 *
 * The bills wallet's key is on the server, which spends from it without
 * asking anyone, but only to return a payment to the wallet that made it.
 */

const RATE_API = "https://api.paycrest.io/v2/rates";
/** Bitdrum's chain ids, against Paycrest's network names. */
const RATE_NETWORKS: Readonly<Record<string, string>> = { celo: "celo", bsc: "bnb-smart-chain" };
const RATE_TTL_MS = 60_000;
/** Naira per USDT outside this range is a broken answer, not the market (about 1,438 on 2026-12-01). */
const RATE_MIN = 500;
const RATE_MAX = 5_000;
/** How often open orders are checked. */
export const WATCH_EVERY_MS = 60_000;
/** Orders older than this are left alone: someone has to look at them. */
const WATCH_SECS = 7 * 86_400;
/** A delivered prepaid meter's token is asked for this long, if FalconPay didn't give it at once. */
const TOKEN_WAIT_SECS = 86_400;
/** After FalconPay or a provider said "not now", the purchase is asked for again this much later... */
const RETRY_SECS = 120;
/** ...this many times in all (about half an hour), before the USDT goes back. */
const MAX_ATTEMPTS = 15;
/** A purchase request with no answer this long is read back by its reference. */
const STALE_BUYING_SECS = 120;
/** One event can't make the desk ask FalconPay about the same order more often than this. */
const ASK_EVERY_MS = 10_000;
const MAX_EVENT_BODY = 64 * 1024;
/** How long a refund waits for its transaction to confirm before leaving it to the next check. */
const REFUND_WAIT_MS = 20_000;
/** A USDT Transfer event. */
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/**
 * Bills from the server's settings, or undefined (with a warning when
 * something was set wrong). On when BITDRUM_BILLS is `on` or a list of wallet
 * addresses, with FalconPay's key in FALCONPAY_SECRET_KEY and the bills
 * wallet's private key in BITDRUM_BILLS_KEY. BITDRUM_AIRTIME and
 * BITDRUM_AIRTIME_KEY, their names while only airtime was sold, still work. A
 * bad setting leaves bills off and the server running, and no key is ever
 * repeated.
 */
export function billsSetting(env: NodeJS.ProcessEnv, network: Network, chains: readonly string[], warn: (msg: string) => void): BillsConfig | undefined {
  const raw = (env.BITDRUM_BILLS ?? env.BITDRUM_AIRTIME)?.trim();
  if (!raw) return undefined;
  const off = (why: string): undefined => {
    warn(`Bills are off: ${why}`);
    return undefined;
  };
  if (network !== "mainnet") return off("they take real USDT, so they run on mainnet only.");
  const apiKey = env.FALCONPAY_SECRET_KEY?.trim();
  if (!apiKey) return off("set FALCONPAY_SECRET_KEY to FalconPay's API key.");
  if (!/^sk_(live|test)_[A-Za-z0-9_-]{8,}$/.test(apiKey)) return off("FALCONPAY_SECRET_KEY doesn't look like a FalconPay key (sk_live_… or sk_test_…).");
  const payChains = ["celo", "bsc"].filter((c) => chains.includes(c));
  if (payChains.length === 0) return off("users pay in USDT on Celo or BNB Smart Chain: add celo or bsc to BITDRUM_EVM_CHAINS.");
  const hex = (env.BITDRUM_BILLS_KEY ?? env.BITDRUM_AIRTIME_KEY)?.trim().replace(/^0x/i, "");
  if (!hex) return off("set BITDRUM_BILLS_KEY to the private key of the wallet that receives bill payments and sends refunds.");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return off("BITDRUM_BILLS_KEY isn't a private key: it should be 64 hexadecimal characters, with or without 0x.");
  const privateKey = `0x${hex.toLowerCase()}`;
  let address: string;
  try {
    address = computeAddress(privateKey);
  } catch {
    return off("BITDRUM_BILLS_KEY isn't a valid private key.");
  }
  // Two programs sending from one address would race for its nonces.
  const cashback = env.BITDRUM_CASHBACK_KEY?.trim().replace(/^0x/i, "").toLowerCase();
  if (cashback && cashback === hex.toLowerCase()) return off("BITDRUM_BILLS_KEY must open a different wallet from the cashback wallet.");
  let wallets: "all" | string[] = "all";
  if (raw.toLowerCase() !== "on") {
    try {
      wallets = [...new Set(raw.split(",").map((a) => getAddress(a.trim().toLowerCase())))];
    } catch {
      return off('BITDRUM_BILLS must be "on" or a comma list of wallet addresses.');
    }
  }
  const webhookSecret = env.FALCONPAY_WEBHOOK_SECRET?.trim();
  return { apiKey, ...(webhookSecret ? { webhookSecret } : {}), privateKey, address, wallets, chains: payChains };
}

/** Naira per USDT, as Paycrest's public rate for selling USDT gives it: what Cracked Studios gets for the USDT it takes. */
export function paycrestRate(doFetch: typeof fetch = (...args) => fetch(...args)): (chain: string) => Promise<string> {
  const cache = new Map<string, { at: number; rate: string }>();
  return async (chain) => {
    const hit = cache.get(chain);
    if (hit && Date.now() - hit.at < RATE_TTL_MS) return hit.rate;
    const network = RATE_NETWORKS[chain];
    if (!network) throw new UserError("Bills are paid in USDT on Celo or BNB Smart Chain.");
    let body: unknown;
    try {
      const res = await doFetch(`${RATE_API}/${network}/USDT/10/NGN?side=sell`, { redirect: "error", signal: AbortSignal.timeout(15_000) });
      body = res.ok ? await cappedJson(res, MAX_EVENT_BODY) : undefined;
    } catch {
      body = undefined;
    }
    const rate = (body as { data?: { sell?: { rate?: unknown } } } | undefined)?.data?.sell?.rate;
    const value = typeof rate === "string" && /^\d{1,6}(\.\d{1,18})?$/.test(rate) ? Number(rate) : Number.NaN;
    if (!(value >= RATE_MIN && value <= RATE_MAX)) throw new UserError("Bitdrum can't price bills right now: the Naira rate isn't available. Nothing was charged. Try again in a few minutes.");
    cache.set(chain, { at: Date.now(), rate: rate as string });
    return rate as string;
  };
}

/** USDT for `kobo` of Naira at `rate` Naira per USDT, rounded up to the millionth, in base units of `decimals`. */
export function usdtFor(kobo: bigint, rate: string, decimals: number): bigint {
  const [whole, fraction = ""] = rate.split(".");
  const rate18 = BigInt(whole!) * 10n ** 18n + BigInt(fraction.padEnd(18, "0").slice(0, 18));
  if (rate18 <= 0n) throw new UserError("Bitdrum can't price bills right now. Nothing was charged.");
  // kobo / 100 Naira, at rate18 / 10^18 Naira per USDT, in millionths: kobo * 10^22 / rate18.
  const micro = (kobo * 10n ** 22n + rate18 - 1n) / rate18;
  return micro * 10n ** BigInt(decimals - 6);
}

export const fmtNaira = (kobo: bigint): string => `₦${fmtToken(kobo, 2, 2)}`;

/** What a user asked to pay, once its account number has been checked. */
export interface BillAsk {
  product: BillProduct;
  /** A provider's id or name, as given. */
  provider: string;
  account: string;
  /** Airtime and electricity: whole Naira. */
  naira?: number;
  /** Data and TV: the plan's code. */
  plan?: string;
  /** Electricity. */
  meterType?: "prepaid" | "postpaid";
}

/** What FalconPay will sell now, and what it costs the company. */
export interface BillOffer {
  product: BillProduct;
  serviceId: string;
  providerName: string;
  variation?: string;
  planName?: string;
  faceKobo: bigint;
  /** What FalconPay takes from the company's balance: the face value less its discount. */
  debitKobo: bigint;
  discountKobo: bigint;
  /** TV and electricity: who the provider says the account belongs to. */
  customer?: BillCustomer;
}

/** What one user's payment service uses. */
export interface BillHooks {
  /** Cracked Studios' bills wallet, which users pay. */
  readonly payTo: string;
  /** Where users pay, in the order tried. */
  readonly chains: readonly string[];
  allowed(evmAddress: string): boolean;
  services(product: BillProduct): Promise<BillService[]>;
  /** A data or TV provider's plans that Bitdrum sells: those within the per-purchase limit. */
  plans(product: "data" | "tv", provider: string): Promise<{ service: BillService; plans: BillPlan[] }>;
  /** Checks FalconPay sells this now, the provider knows the account, and the company's balance covers it. Buys nothing. */
  offer(ask: BillAsk): Promise<BillOffer>;
  /** Who the provider says an account belongs to, again. Undefined: it doesn't know the number. */
  verify(product: "tv" | "electricity", serviceId: string, account: string, variation?: string): Promise<BillCustomer | undefined>;
  /** The USDT a bill's face value costs on `chain`. */
  usdtPrice(chain: string, faceKobo: bigint): Promise<{ units: bigint; decimals: number; rate: string }>;
  /** Holds the company's FalconPay balance for an approved order, or refuses it before any USDT moves. */
  hold(orderId: string, debitKobo: bigint): Promise<void>;
  release(orderId: string): void;
  /** Takes an order as far as it can go: confirms its payment, pays the bill, or sends the USDT back. */
  fulfil(orderId: string): Promise<void>;
}

export interface RefundState {
  status: "pending" | "completed" | "failed";
  txHash?: string;
}

/** Cracked Studios' bills wallet. `companyWallet` in production; a fake in tests. */
export interface BillsWallet {
  readonly address: string;
  /**
   * Whether `txHash` paid this wallet exactly `units` of USDT from `from`:
   * "paid", "reverted" (mined, and moved nothing), "mismatch" (mined, but
   * not that payment), or undefined while it isn't mined.
   */
  received(chain: string, txHash: string, from: string, units: bigint): Promise<"paid" | "reverted" | "mismatch" | undefined>;
  /** Sends `units` of USDT on `chain` to `to`, once per `key`, and says where it stands. Throws when nothing could be sent yet. */
  refund(key: string, chain: string, to: string, units: bigint): Promise<RefundState>;
  close(): void;
}

const refundState = (s: EvmSendStatus): RefundState => ({ status: s.status, ...(s.txHash ? { txHash: s.txHash } : {}) });

/** Refunds through the same journaled sender as the wallets' own USDT payments: signed once, recorded, then broadcast. */
export function companyWallet(evm: EvmUsdt, waitMs = REFUND_WAIT_MS): BillsWallet {
  const word = (address: string) => `0x${"0".repeat(24)}${address.slice(2).toLowerCase()}`;
  return {
    address: evm.address,
    async received(chainId, txHash, from, units) {
      const c = evm.chain(chainId);
      const r = await evm.rpcFor(c).receipt(txHash);
      if (!r) return undefined;
      if (r.status !== 1) return "reverted";
      const paid = (r.logs ?? []).some(
        (l) =>
          l.address.toLowerCase() === c.usdt.toLowerCase() &&
          l.topics[0] === TRANSFER &&
          l.topics[1]?.toLowerCase() === word(from) &&
          l.topics[2]?.toLowerCase() === word(evm.address) &&
          /^0x[0-9a-f]{1,64}$/i.test(l.data) &&
          BigInt(l.data) === units,
      );
      return paid ? "paid" : "mismatch";
    },
    async refund(key, chainId, to, units) {
      // Signed before: its outcome is on-chain. One refused on broadcast can be signed again.
      if (evm.has(key) && !evm.notSent(key)) return refundState(await evm.status(key));
      const c = evm.chain(chainId);
      const q = await evm.quote(c.id, to, unitsToNumber(units, c.decimals));
      if (q.units !== units || q.recipient !== getAddress(to)) throw new Error("the refund couldn't be built for the exact amount");
      await evm.sendOrKeep(key, q);
      return refundState(await evm.settled(key, waitMs));
    },
    close: () => evm.close(),
  };
}

/** Reads and writes users' records without opening their wallets. */
export interface BillStores {
  /** Every wallet's user id and records file. */
  files(): Iterable<{ id: string; file: string }>;
  withStore<T>(id: string, work: (store: Store) => T): T | undefined;
}

export interface BillDeskOptions {
  config: Pick<BillsConfig, "wallets" | "chains" | "webhookSecret">;
  falconpay: FalconPayApi;
  wallet: BillsWallet;
  /** Naira per USDT on a chain. */
  rate: (chain: string) => Promise<string>;
  stores: BillStores;
  log: (msg: string) => void;
  /** 0: no timer (tests call `check`). */
  watchEveryMs?: number;
}

/** The orders in one wallet's records that still need the desk. Read-only, and with no passkey. */
export function openBillOrders(file: string): string[] {
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 100 });
  try {
    // A wallet not opened since bills arrived has none.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bill_orders'").get()) return [];
    const at = now();
    const rows = db
      .prepare(
        `SELECT id FROM bill_orders
         WHERE (status IN ('paying', 'paid', 'buying', 'processing', 'refund_pending') AND created_at >= ?)
            OR (status = 'completed' AND product = 'electricity' AND variation = 'prepaid' AND token IS NULL AND finished_at >= ?)`,
      )
      .all(at - WATCH_SECS, at - TOKEN_WAIT_SECS) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  } finally {
    db.close();
  }
}

async function readBody(req: http.IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_EVENT_BODY) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** A delivered prepaid meter whose token hasn't come yet. */
const awaitingToken = (r: BillRow) => r.status === "completed" && r.product === "electricity" && r.variation === "prepaid" && r.token === null && (r.finished_at ?? r.updated_at) >= now() - TOKEN_WAIT_SECS;

export class BillDesk {
  /** Naira held on the company's FalconPay balance for orders between approval and FalconPay's answer. */
  private readonly held = new Map<string, bigint>();
  /** One run per order at a time. */
  private readonly working = new Map<string, Promise<void>>();
  private readonly asked = new Map<string, number>();
  /** Holds are decided one at a time, so two can't both count on the same balance. */
  private turn: Promise<unknown> = Promise.resolve();
  private round?: Promise<number>;
  private readonly timer?: NodeJS.Timeout;
  /** When an event with a bad signature was last logged: once in ten minutes is enough to notice. */
  private badSignatureLoggedAt = 0;

  constructor(private readonly o: BillDeskOptions) {
    const every = o.watchEveryMs ?? WATCH_EVERY_MS;
    if (every > 0) {
      this.timer = setInterval(() => void this.check().catch((err) => o.log(`bills check: ${errorMessage(err)}`)), every);
      this.timer.unref();
    }
  }

  /** The production desk: FalconPay with the server's key, the bills wallet from its key, and Paycrest's public rate. */
  static async open(config: AppConfig, stores: BillStores, log: (msg: string) => void): Promise<BillDesk> {
    const b = config.bills;
    if (!b) throw new Error("Bills aren't configured.");
    const evm = await EvmUsdt.connect({ signer: keySigner(b.privateKey), chains: b.chains, rpc: config.evmUsdt?.rpc, dataDir: path.join(config.dataDir, "bills"), log });
    if (evm.address !== b.address) {
      evm.close();
      throw new Error(`the bills key opened ${evm.address}, not ${b.address}`);
    }
    const falconpay = sharedFalconPay(b.apiKey);
    const desk = new BillDesk({ config: b, falconpay, wallet: companyWallet(evm), rate: paycrestRate(), stores, log });
    log(`Bills on for ${b.wallets === "all" ? "every wallet" : `${b.wallets.length} wallet${b.wallets.length === 1 ? "" : "s"}`}: paid in USDT on ${b.chains.map((c) => EVM_CHAINS[c]?.name ?? c).join(" or ")} to ${evm.address}`);
    if (!b.webhookSecret) log("Bills: FALCONPAY_WEBHOOK_SECRET isn't set, so FalconPay's events only prompt a status check.");
    void falconpay.spendable().then(
      (kobo) => log(`FalconPay balance for bills: ${fmtNaira(kobo)}${kobo < 100_000n ? ": fund it to sell bills" : ""}`),
      (err) => log(`FalconPay balance unreadable: ${errorMessage(err)}`),
    );
    return desk;
  }

  get address(): string {
    return this.o.wallet.address;
  }

  forUser(userId: string): BillHooks {
    return {
      payTo: this.o.wallet.address,
      chains: this.o.config.chains,
      allowed: (evmAddress) => this.allowed(evmAddress),
      services: (product) => this.o.falconpay.services(product),
      plans: (product, provider) => this.plans(product, provider),
      offer: (ask) => this.offer(ask),
      verify: (product, serviceId, account, variation) => this.o.falconpay.verify(product, serviceId, account, variation),
      usdtPrice: (chain, faceKobo) => this.usdtPrice(chain, faceKobo),
      hold: (orderId, debitKobo) => this.hold(`${userId}/${orderId}`, debitKobo),
      release: (orderId) => void this.held.delete(`${userId}/${orderId}`),
      fulfil: (orderId) => this.work(userId, orderId),
    };
  }

  allowed(evmAddress: string): boolean {
    const w = this.o.config.wallets;
    if (w === "all") return true;
    try {
      return w.includes(getAddress(evmAddress));
    } catch {
      return false;
    }
  }

  private heldTotal(): bigint {
    let sum = 0n;
    for (const kobo of this.held.values()) sum += kobo;
    return sum;
  }

  async plans(product: "data" | "tv", provider: string): Promise<{ service: BillService; plans: BillPlan[] }> {
    const service = findService(await this.o.falconpay.services(product), product, provider);
    const all = await this.o.falconpay.plans(product, service.serviceId);
    const max = BigInt(BILL_MAX_NAIRA) * 100n;
    const min = BigInt(BILL_MIN_NAIRA) * 100n;
    return { service, plans: all.filter((p) => p.priceKobo >= min && p.priceKobo <= max && p.priceKobo >= service.minKobo && p.priceKobo <= service.maxKobo) };
  }

  async offer(ask: BillAsk): Promise<BillOffer> {
    const { product } = ask;
    const service = findService(await this.o.falconpay.services(product), product, ask.provider);
    let faceKobo: bigint;
    let variation: string | undefined;
    let planName: string | undefined;
    if (product === "data" || product === "tv") {
      if (!ask.plan) throw new UserError(`Choose a ${product === "tv" ? "package" : "bundle"}: bill_options lists ${service.name}'s with their prices.`);
      if (ask.naira !== undefined) throw new UserError(`A ${product === "tv" ? "package" : "bundle"} has its own price: leave amount_naira out.`);
      const plan = (await this.plans(product, service.serviceId)).plans.find((p) => p.code === ask.plan);
      if (!plan) throw new UserError(`${service.name} has no plan "${ask.plan.slice(0, 40)}" that Bitdrum sells. bill_options lists them, up to ${fmtNaira(BigInt(BILL_MAX_NAIRA) * 100n)}.`);
      // The plan's own price: FalconPay's quote doesn't check it, and a different amount is refused at payment.
      faceKobo = plan.priceKobo;
      variation = plan.code;
      planName = plan.name;
    } else {
      if (ask.plan !== undefined) throw new UserError(`${product === "airtime" ? "Airtime" : "Electricity"} takes an amount, not a plan.`);
      const naira = ask.naira;
      if (naira === undefined || !Number.isSafeInteger(naira)) throw new UserError("Give the amount in whole Naira, e.g. 1000.");
      faceKobo = BigInt(naira) * 100n;
      if (product === "electricity") {
        if (!ask.meterType) throw new UserError("Say whether the meter is prepaid or postpaid.");
        variation = ask.meterType;
      }
    }
    const floor = service.minKobo > BigInt(BILL_MIN_NAIRA) * 100n ? service.minKobo : BigInt(BILL_MIN_NAIRA) * 100n;
    const ceiling = service.maxKobo < BigInt(BILL_MAX_NAIRA) * 100n ? service.maxKobo : BigInt(BILL_MAX_NAIRA) * 100n;
    if (faceKobo < floor || faceKobo > ceiling) throw new UserError(`${service.name} ${product === "electricity" ? "electricity" : product} is sold from ${fmtNaira(floor)} to ${fmtNaira(ceiling)} a purchase through Bitdrum.`);
    let customer: BillCustomer | undefined;
    if (product === "tv" || product === "electricity") {
      // FalconPay's check takes a meter's type; a TV package isn't part of it.
      customer = await this.o.falconpay.verify(product, service.serviceId, ask.account, product === "electricity" ? variation : undefined);
      if (!customer) {
        throw new UserError(
          product === "tv"
            ? `${service.name} doesn't recognise this smartcard number. Check it, and the provider.`
            : `${service.name} doesn't recognise this as a ${variation} meter. Check the number, the meter type and the provider.`,
        );
      }
    }
    const [quote, spendable] = await Promise.all([this.o.falconpay.quote(product, service.serviceId, faceKobo, variation), this.o.falconpay.spendable()]);
    if (spendable - this.heldTotal() < quote.debitKobo) {
      this.o.log(`bills: the FalconPay balance (${fmtNaira(spendable)}) can't cover a ${fmtNaira(faceKobo)} ${product} purchase: fund it`);
      throw new UserError("Bitdrum can't pay bills right now. Nothing was charged. Try again later.");
    }
    return {
      product,
      serviceId: service.serviceId,
      providerName: service.name,
      ...(variation ? { variation } : {}),
      ...(planName ? { planName } : {}),
      faceKobo,
      debitKobo: quote.debitKobo,
      discountKobo: quote.discountKobo,
      ...(customer ? { customer } : {}),
    };
  }

  async usdtPrice(chain: string, faceKobo: bigint): Promise<{ units: bigint; decimals: number; rate: string }> {
    const c = EVM_CHAINS[chain];
    if (!c || !this.o.config.chains.includes(chain)) throw new UserError(`Bills are paid in USDT on ${this.o.config.chains.map((id) => EVM_CHAINS[id]?.name ?? id).join(" or ")}.`);
    const rate = await this.o.rate(chain);
    return { units: usdtFor(faceKobo, rate, c.decimals), decimals: c.decimals, rate };
  }

  private hold(key: string, debitKobo: bigint): Promise<void> {
    const run = this.turn.then(async () => {
      this.held.delete(key);
      const spendable = await this.o.falconpay.spendable();
      if (spendable - this.heldTotal() < debitKobo) {
        this.o.log(`bills: the FalconPay balance (${fmtNaira(spendable)}) can't cover an approved order: fund it`);
        throw new UserError("Bitdrum can't pay bills right now. Nothing was charged. Try again later.");
      }
      this.held.set(key, debitKobo);
    });
    this.turn = run.catch(() => {});
    return run;
  }

  /** Checks every open order once and takes each as far as it can go. One round at a time. */
  check(): Promise<number> {
    return (this.round ??= this.pass().finally(() => {
      this.round = undefined;
    }));
  }

  private async pass(): Promise<number> {
    const open: Array<{ userId: string; orderId: string }> = [];
    for (const w of this.o.stores.files()) {
      try {
        if (fs.existsSync(w.file)) open.push(...openBillOrders(w.file).map((orderId) => ({ userId: w.id, orderId })));
      } catch {
        // Locked or unreadable: the next round tries again.
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    for (const o of open) await this.work(o.userId, o.orderId);
    return open.length;
  }

  /** FalconPay's events. Each is acknowledged at once, as FalconPay asks; what it means is read back from FalconPay. */
  webhook(): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> {
    return async (req, res) => {
      const reply = (status: number, text: string) => void res.writeHead(status, { "Content-Type": "text/plain", "Cache-Control": "no-store" }).end(text);
      if (req.method !== "POST") return reply(405, "POST only");
      if (Number(req.headers["content-length"] ?? 0) > MAX_EVENT_BODY) return reply(413, "too large");
      const raw = await readBody(req);
      if (!raw) return reply(413, "too large");
      const secret = this.o.config.webhookSecret;
      if (secret && !verifyFalconPaySignature(raw, req.headers["x-falconpay-signature"], req.headers["x-falconpay-timestamp"], secret)) {
        if (Date.now() - this.badSignatureLoggedAt > 10 * 60_000) {
          this.badSignatureLoggedAt = Date.now();
          const sig = req.headers["x-falconpay-signature"];
          this.o.log(
            `bills: an event's signature didn't match FALCONPAY_WEBHOOK_SECRET (signature header ${typeof sig !== "string" ? "missing" : sig.includes("v1=") ? "t=…,v1=…" : "present"}, ` +
              `timestamp header ${req.headers["x-falconpay-timestamp"] ? "present" : "missing"}). If FalconPay's dashboard shows failed deliveries, check that secret on Render.`,
          );
        }
        return reply(401, "invalid signature");
      }
      let reference: unknown;
      try {
        const body = JSON.parse(raw.toString("utf8")) as { reference?: unknown; data?: { reference?: unknown } } | null;
        reference = body?.reference ?? body?.data?.reference;
      } catch {
        return reply(400, "invalid body");
      }
      const route = parseBillReference(reference);
      if (!route) return reply(200, "ignored");
      reply(200, "ok");
      this.o.log(`bills: FalconPay event for bill ${route.orderId}`);
      const key = `${route.userId}/${route.orderId}`;
      if (Date.now() - (this.asked.get(key) ?? 0) < ASK_EVERY_MS) return;
      this.asked.set(key, Date.now());
      if (this.asked.size > 10_000) this.asked.clear();
      void this.work(route.userId, route.orderId);
    };
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.o.wallet.close();
  }

  // ---- one order ----

  private row(userId: string, orderId: string): BillRow | undefined {
    return this.o.stores.withStore(userId, (s) => s.getBill(orderId));
  }

  private write<T>(userId: string, work: (store: Store) => T): T | undefined {
    return this.o.stores.withStore(userId, work);
  }

  private release(userId: string, orderId: string): void {
    this.held.delete(`${userId}/${orderId}`);
  }

  /** Runs `advance` for one order, once at a time. */
  private work(userId: string, orderId: string): Promise<void> {
    const key = `${userId}/${orderId}`;
    const running = this.working.get(key);
    if (running) return running;
    const run = this.advance(userId, orderId)
      .catch((err) => this.o.log(`bill ${orderId}: ${errorMessage(err)}`))
      .finally(() => this.working.delete(key));
    this.working.set(key, run);
    return run;
  }

  /** Takes an open order step by step as far as it can go now. */
  private async advance(userId: string, orderId: string): Promise<void> {
    for (let step = 0; step < 5; step++) {
      const row = this.row(userId, orderId);
      if (!row) return;
      if (row.status === "paying") await this.confirmPayment(userId, row);
      else if (row.status === "paid") await this.buy(userId, row);
      else if (row.status === "buying" || row.status === "processing" || awaitingToken(row)) await this.track(userId, row);
      else if (row.status === "refund_pending") await this.refund(userId, row);
      else return;
      const after = this.row(userId, orderId);
      if (after?.status === row.status && after.token === row.token) return;
    }
  }

  /** Whether the user's USDT has arrived, from the payment's own transaction. */
  private async confirmPayment(userId: string, row: BillRow): Promise<void> {
    // No transaction yet: the wallet's own run records it, or settles the order.
    if (!row.pay_tx) return;
    const seen = await this.o.wallet.received(row.chain, row.pay_tx, row.payer, BigInt(row.units)).catch((err) => {
      this.o.log(`bill ${row.id}: payment unknown for now: ${errorMessage(err)}`);
      return undefined;
    });
    if (seen === "paid") {
      this.write(userId, (s) => s.transitionBill(row.id, "paying", "paid"));
    } else if (seen === "reverted") {
      this.release(userId, row.id);
      this.write(userId, (s) => {
        if (s.transitionBill(row.id, "paying", "failed")) s.updateBill(row.id, { error: "The USDT payment didn't go through, so nothing was bought and your USDT didn't move." });
      });
    } else if (seen === "mismatch") {
      this.o.log(`bill ${row.id}: its transaction isn't the approved payment, so the order is left for a person to check`);
    }
  }

  /** Pays the bill for an order whose USDT has arrived. */
  private async buy(userId: string, row: BillRow): Promise<void> {
    if (row.next_try_at !== null && row.next_try_at > now()) return;
    const product = row.product as BillProduct;
    const needsPhone = product === "tv" || product === "electricity";
    if (!row.account || (needsPhone && !row.contact_phone)) return this.toRefund(userId, row.id, "paid", "Bitdrum no longer had this order's account number, so it couldn't pay the bill.");
    if (!this.write(userId, (s) => s.transitionBill(row.id, "paid", "buying"))) return;
    const faceKobo = BigInt(row.naira_kobo);
    let outcome: PayOutcome;
    try {
      // A fresh quote: the one checked before the human approved may have lapsed.
      const quote = await this.o.falconpay.quote(product, row.service_id, faceKobo, row.variation ?? undefined);
      outcome = await this.o.falconpay.pay({
        reference: billReference(userId, row.id),
        product,
        serviceId: row.service_id,
        faceKobo,
        account: row.account,
        ...(row.variation ? { variation: row.variation } : {}),
        ...(needsPhone && row.contact_phone ? { phone: row.contact_phone } : {}),
        quote,
      });
    } catch (err) {
      // The quote failed, so nothing was asked for. A refusal of the purchase itself won't change by waiting.
      const status = err instanceof FalconPayError ? err.status : undefined;
      if (!(err instanceof UserError)) this.o.log(`bill ${row.id}: quote failed: ${errorMessage(err)}`);
      outcome = status !== undefined && [400, 401, 403, 422].includes(status) ? { kind: "declined", status } : { kind: "retry", status: status ?? 0 };
    }
    await this.record(userId, row, outcome);
  }

  private async record(userId: string, row: BillRow, out: PayOutcome): Promise<void> {
    const attempts = row.attempts + 1;
    if (out.kind === "completed") {
      this.release(userId, row.id);
      this.write(userId, (s) => s.updateBill(row.id, { status: "completed", attempts, error: null, ...delivered(out) }));
      return;
    }
    if (out.kind === "pending") {
      this.write(userId, (s) => s.updateBill(row.id, { status: "processing", attempts, ...(out.reference ? { falcon_ref: out.reference } : {}) }));
      return;
    }
    if (out.kind === "declined") {
      this.o.log(`bill ${row.id}: FalconPay declined the purchase (${out.status})`);
      return this.toRefund(userId, row.id, "buying", out.status === 422 ? "FalconPay declined this purchase, so nothing was bought." : "FalconPay refused Bitdrum's request, so nothing was bought.", attempts);
    }
    if (out.kind === "retry") {
      if (attempts >= MAX_ATTEMPTS) return this.toRefund(userId, row.id, "buying", "The provider's service stayed unavailable, so nothing was bought.", attempts);
      this.write(userId, (s) => {
        if (s.transitionBill(row.id, "buying", "paid")) s.updateBill(row.id, { attempts, next_try_at: now() + RETRY_SECS });
      });
      return;
    }
    // Placed before, or its answer was lost: only its status can tell. It stays "buying" until that does.
    this.write(userId, (s) => s.updateBill(row.id, { attempts }));
    const fresh = this.row(userId, row.id);
    if (fresh) await this.track(userId, fresh);
  }

  /** Reads a purchase back from FalconPay by its reference, and records what it says. */
  private async track(userId: string, row: BillRow): Promise<void> {
    let st: BillStatus | undefined;
    try {
      st = await this.o.falconpay.status(billReference(userId, row.id));
    } catch (err) {
      this.o.log(`bill ${row.id}: status unknown for now: ${errorMessage(err)}`);
      return;
    }
    if (!st) {
      // FalconPay has no purchase under this reference. A request still on its way could look the same,
      // so only one asked long enough ago is asked for again, under the same reference: FalconPay refuses a second.
      if (row.status === "buying" && row.updated_at <= now() - STALE_BUYING_SECS) this.write(userId, (s) => s.transitionBill(row.id, "buying", "paid"));
      return;
    }
    if (st.state === "completed") {
      this.release(userId, row.id);
      this.write(userId, (s) => {
        const current = s.getBill(row.id);
        if (current?.status === row.status) s.updateBill(row.id, { status: "completed", error: null, ...delivered(st, current) });
      });
      return;
    }
    if (row.status === "completed") return;
    const refs = { ...(st.reference ? { falcon_ref: st.reference } : {}) };
    if (st.state === "failed") return this.toRefund(userId, row.id, row.status, "FalconPay couldn't deliver this purchase.", undefined, refs);
    if (row.status === "buying") {
      this.write(userId, (s) => {
        if (s.transitionBill(row.id, "buying", "processing")) s.updateBill(row.id, refs);
      });
    }
  }

  /** Nothing will be bought: the order moves to refund_pending and its USDT starts back. */
  private async toRefund(userId: string, orderId: string, from: BillOrderStatus, why: string, attempts?: number, extra: Partial<BillRow> = {}): Promise<void> {
    this.release(userId, orderId);
    const moved = this.write(userId, (s) => {
      if (!s.transitionBill(orderId, from, "refund_pending")) return false;
      s.updateBill(orderId, { error: why, ...(attempts !== undefined ? { attempts } : {}), ...extra });
      return true;
    });
    const row = moved ? this.row(userId, orderId) : undefined;
    if (row) await this.refund(userId, row);
  }

  /** Sends the order's USDT back to the wallet that paid it, once. */
  private async refund(userId: string, row: BillRow): Promise<void> {
    let s: RefundState;
    try {
      s = await this.o.wallet.refund(`${row.id}-refund`, row.chain, row.payer, BigInt(row.units));
    } catch (err) {
      // Usually the bills wallet is short of USDT or gas. It's tried again every round.
      this.o.log(`bill ${row.id}: refund not sent yet: ${errorMessage(err)}`);
      return;
    }
    if (s.txHash && s.txHash !== row.refund_tx) this.write(userId, (st) => st.updateBill(row.id, { refund_tx: s.txHash! }));
    if (s.status === "completed") this.write(userId, (st) => st.transitionBill(row.id, "refund_pending", "refunded"));
    else if (s.status === "failed") {
      this.o.log(`bill ${row.id}: the refund transaction failed: a person must return ${unitsToNumber(BigInt(row.units), row.decimals)} USDT on ${row.chain} to the wallet that paid`);
    }
  }
}

/** What a delivered purchase adds to its order. A token, once recorded, is never replaced. */
function delivered(d: { reference?: string; debitKobo?: bigint; discountKobo?: bigint; token?: string; energy?: string }, current?: BillRow): Partial<BillRow> {
  return {
    ...(d.reference ? { falcon_ref: d.reference } : {}),
    ...(d.debitKobo !== undefined ? { debit_kobo: d.debitKobo.toString() } : {}),
    ...(d.discountKobo !== undefined ? { discount_kobo: d.discountKobo.toString() } : {}),
    ...(d.token && !current?.token ? { token: d.token } : {}),
    ...(d.energy && !current?.energy ? { energy: d.energy } : {}),
  };
}

/** What a product's account number is called, for messages. */
export const accountKind = (product: string): string => ACCOUNT_KIND[product as BillProduct] ?? "account number";
