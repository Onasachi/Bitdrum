import crypto from "node:crypto";
import { ZeroAddress, formatUnits, getAddress } from "ethers";
import { UserError } from "../errors.js";
import type { EvmChain } from "./evm-chains.js";
import type { EvmUsdt } from "./evm.js";
import { cappedJson } from "./market.js";
import { mostWithFee, nairaFeeKobo, pickBanks } from "./ramp.js";
import type { FeeChoice, NairaBank, NairaFeePolicy, NairaPayoutPlan, NairaPayoutProgress, NairaPayoutQuote, NairaRecipient, NairaRoutePrice, UsdtNairaApi, UsdtNairaInput } from "./types.js";

/**
 * USDT to a Nigerian bank account through Paycrest.
 *
 * Like the Busha route this step isn't atomic: the wallet sends USDT to a
 * one-time deposit address and a provider pays the bank. So nothing is ordered
 * until the human has approved, the order is checked against that approval
 * before any USDT moves, and the send goes through the journal, so it happens
 * at most once. Paycrest leaves customer checks to its senders, so that duty
 * sits with whoever operates this server: PaymentService asks for Self's ID
 * check (`ServiceDeps.paycrestIdentity`) before any quote or payout here.
 *
 * Bank details pass through in memory for one payout and are never stored.
 * Paycrest's answers are untrusted: its free text never reaches the agent.
 */

const API = "https://api.paycrest.io/v2";
const TIMEOUT_MS = 20_000;
const MAX_BODY = 512 * 1024;
const BANKS_TTL_MS = 15 * 60_000;
const FEE_TTL_MS = 5 * 60_000;
/** Bitdrum's chain ids, against Paycrest's network names. */
const NETWORKS: Readonly<Record<string, string>> = { celo: "celo", bsc: "bnb-smart-chain" };
/** Paycrest's smallest order, $0.50, in cents. */
const MIN_CENTS = 50n;
/** A real Celo transfer with gas paid in USDT set a 191k gas limit in November 2026. */
const TRANSFER_GAS = 250_000n;
/** The least the bank may receive unless the human approves less: 99% of the quote. */
const DEFAULT_FLOOR_BPS = 9_900n;
/** Below this a quote is refused outright, whatever minimum was asked for. */
const LOWEST_FLOOR_BPS = 5_000n;
const DEPOSIT_WAIT_MS = 45_000;
/** An order with less time left than this could expire while its deposit is on the way. */
const MIN_ORDER_LIFE_MS = 60_000;

const ORDER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BANK_CODE = /^[A-Z0-9]{4,12}$/;
const ACCOUNT_NUMBER = /^\d{6,12}$/;
const BANK_NAME = /^[A-Za-z0-9 .,'&()/-]{1,80}$/;
/** It's shown to the human as a name, so it has to look like one. */
const ACCOUNT_NAME = /^[\p{L}\p{M}0-9 .,'&()/-]{2,100}$/u;
/** A decimal string that says zero. */
const NOTHING = /^0*(\.0*)?$/;
/**
 * Ties an order to a hosted user's records, so a webhook can find them without
 * opening a wallet. Paycrest refuses dots here. The payout id has a fixed
 * length at the end, so hyphens inside a user id can't blur where it starts.
 */
const REFERENCE = /^bd-(owner|u_[\w-]{6,32})-(po_[0-9a-f-]{36})$/;

/** A refusal in fixed wording. Paycrest's own text never reaches the agent. */
class PaycrestError extends UserError {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

const malformed = () => new UserError("Paycrest sent an answer Bitdrum couldn't read. Nothing was sent.");

function refusal(status: number, field?: unknown): PaycrestError {
  if (status === 429) return new PaycrestError("Paycrest is busy right now. Nothing was sent. Try again in a minute.", status);
  if (status === 401 || status === 403) return new PaycrestError("Paycrest refused this server's access. Nothing was sent.", status);
  if (status === 503) return new PaycrestError("No Paycrest provider can pay this right now. Nothing was sent. Try again later.", status);
  if (status >= 500) return new PaycrestError("Paycrest couldn't complete this right now. Nothing was sent. Try again in a few minutes.", status);
  // The field only picks one of these fixed messages, so none of Paycrest's wording gets through.
  const part = typeof field === "string" ? field.toLowerCase() : "";
  if (part === "destination") return new PaycrestError("Paycrest refused this bank or account. Nothing was sent. Check the bank and the account number.", status);
  if (part === "rate") return new PaycrestError("No Paycrest provider can pay this amount right now. Nothing was sent. Try again later or try a different amount.", status);
  if (part.includes("fee")) return new PaycrestError("Paycrest refused Bitdrum's fee on this payout. Nothing was sent. This is a problem on Bitdrum's side, so changing the amount or account won't help.", status);
  if (part === "reference" || part === "source") return new PaycrestError("Paycrest refused how Bitdrum built this order. Nothing was sent. This is a problem on Bitdrum's side, so changing the amount or account won't help.", status);
  return new PaycrestError("Paycrest refused this payout. Nothing was sent. Check the bank, the account number and the amount.", status);
}

/** A decimal string to base units. Refuses precision it can't hold, because these are amounts to send exactly. */
function unitsOf(v: unknown, decimals: number): bigint {
  if (typeof v !== "string" || !/^\d{1,15}(\.\d{1,18})?$/.test(v)) throw malformed();
  const [whole, fraction = ""] = v.split(".");
  if (fraction.replace(/0+$/, "").length > decimals) throw malformed();
  return BigInt(whole + fraction.padEnd(decimals, "0").slice(0, decimals));
}

/** Base units as the plain decimal Paycrest takes. */
function decimalText(units: bigint, decimals: number): string {
  const text = formatUnits(units, decimals);
  return text.endsWith(".0") ? text.slice(0, -2) : text;
}

/** What an amount pays at a rate, in kobo, rounded down. */
const koboFor = (units: bigint, decimals: number, rate: string) => (units * unitsOf(rate, 18) * 100n) / 10n ** BigInt(decimals + 18);

/** Bitdrum's fee on this much USDT, worked out in Naira at this rate and rounded down to six decimals in the sender's favour. */
function feeInUsdt(fee: NairaFeePolicy, units: bigint, decimals: number, rate: string): bigint {
  const kobo = nairaFeeKobo(fee, koboFor(units, decimals, rate));
  const step = 10n ** BigInt(Math.max(decimals - 6, 0));
  return ((kobo * 10n ** BigInt(decimals + 16)) / unitsOf(rate, 18) / step) * step;
}

function usdtCents(amount: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0) throw new UserError("A payout amount must be positive.");
  const cents = Math.round(amount * 100);
  if (!Number.isSafeInteger(cents) || Math.abs(cents / 100 - amount) > 1e-9) throw new UserError("A payout amount can have at most two decimal places.");
  return BigInt(cents);
}

export interface PaycrestOrder {
  id: string;
  status: string;
  reference: string | null;
  /** Not on every answer: an order's create response doesn't always repeat it. */
  amount: string | null;
  rate: string;
  senderFee: string;
  transactionFee: string;
  amountPaid: string;
  amountReturned: string;
  providerAccount: Record<string, unknown>;
  source: Record<string, unknown>;
  destination: Record<string, unknown>;
}

function parseOrder(raw: unknown): PaycrestOrder {
  const o = raw as Record<string, unknown> | null | undefined;
  if (!o || typeof o !== "object" || typeof o.id !== "string" || !ORDER_ID.test(o.id) || typeof o.status !== "string") throw malformed();
  const text = (v: unknown) => (typeof v === "string" ? v : "0");
  const part = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
  return {
    id: o.id,
    status: o.status,
    reference: typeof o.reference === "string" ? o.reference : null,
    amount: typeof o.amount === "string" ? o.amount : null,
    rate: text(o.rate),
    senderFee: text(o.senderFee),
    transactionFee: text(o.transactionFee),
    amountPaid: text(o.amountPaid),
    amountReturned: text(o.amountReturned),
    providerAccount: part(o.providerAccount),
    source: part(o.source),
    destination: part(o.destination),
  };
}

export class PaycrestClient {
  private banksCache?: { at: number; banks: NairaBank[] };
  private readonly fees = new Map<string, { at: number; units: bigint }>();

  constructor(
    private readonly apiKey: string,
    // Looked up per call, so requests go through the egress guard around the global fetch.
    private readonly doFetch: typeof fetch = (...args) => fetch(...args),
  ) {}

  private async call(path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.doFetch(`${API}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { "API-Key": this.apiKey, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // The key goes to this one host and is never carried across a redirect.
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new PaycrestError("Couldn't reach Paycrest. Nothing was sent. Try again in a minute.");
    }
    if (!res.ok) {
      const answer = (await cappedJson(res, MAX_BODY).catch(() => undefined)) as { data?: { field?: unknown } | null } | null | undefined;
      throw refusal(res.status, answer?.data?.field);
    }
    let json: unknown;
    try {
      json = await cappedJson(res, MAX_BODY);
    } catch {
      throw malformed();
    }
    return (json as { data?: unknown } | null | undefined)?.data;
  }

  /** The Nigerian banks Paycrest pays out to. */
  async banks(): Promise<NairaBank[]> {
    if (this.banksCache && Date.now() - this.banksCache.at < BANKS_TTL_MS) return this.banksCache.banks;
    const d = await this.call("/institutions/NGN");
    if (!Array.isArray(d)) throw malformed();
    const banks = (d as Array<{ code?: unknown; name?: unknown }>).flatMap((b) =>
      typeof b?.code === "string" && BANK_CODE.test(b.code) && typeof b.name === "string" && BANK_NAME.test(b.name) ? [{ code: b.code, name: b.name }] : [],
    );
    if (banks.length === 0) throw malformed();
    this.banksCache = { at: Date.now(), banks };
    return banks;
  }

  /** Paycrest's fee per order on a chain, read live, for the USDT contract this wallet holds. */
  async networkFee(chain: EvmChain): Promise<bigint> {
    const network = NETWORKS[chain.id]!;
    const hit = this.fees.get(network);
    if (hit && Date.now() - hit.at < FEE_TTL_MS) return hit.units;
    const d = await this.call(`/tokens?network=${network}`);
    const list = (Array.isArray(d) ? d : []) as Array<{ symbol?: unknown; network?: unknown; contractAddress?: unknown; networkFee?: unknown }>;
    const token = list.find((t) => t?.symbol === "USDT" && t?.network === network);
    if (!token || typeof token.contractAddress !== "string") throw new UserError(`Paycrest isn't taking USDT on ${chain.name} right now. Nothing was sent.`);
    let contract: string;
    try {
      contract = getAddress(token.contractAddress.toLowerCase());
    } catch {
      throw malformed();
    }
    if (contract !== getAddress(chain.usdt)) throw new UserError(`Paycrest takes a different USDT contract on ${chain.name} from the one this wallet holds. Nothing was sent.`);
    const units = unitsOf(token.networkFee, chain.decimals);
    this.fees.set(network, { at: Date.now(), units });
    return units;
  }

  /** Naira per USDT for this amount, with at least one provider ready to pay it. */
  async rate(chain: EvmChain, amount: string): Promise<string> {
    const d = (await this.call(`/rates/${NETWORKS[chain.id]}/USDT/${amount}/NGN?side=sell`)) as { sell?: { rate?: unknown; providerIds?: unknown } } | null | undefined;
    if (!Array.isArray(d?.sell?.providerIds) || d.sell.providerIds.length === 0) throw new PaycrestError("No Paycrest provider can pay that amount right now. Nothing was sent. Try again later.");
    const rate = d.sell.rate;
    if (typeof rate !== "string" || unitsOf(rate, 18) === 0n) throw malformed();
    return rate;
  }

  /** The name on an account, as the bank has it. */
  async accountName(bankCode: string, accountNumber: string): Promise<string> {
    let d: unknown;
    try {
      d = await this.call("/verify-account", { institution: bankCode, accountIdentifier: accountNumber });
    } catch (err) {
      if (err instanceof PaycrestError && (err.status === 400 || err.status === 404 || err.status === 422)) throw new UserError("That bank doesn't recognise this account number. Nothing was sent.");
      throw err;
    }
    const name = typeof d === "string" ? d.normalize("NFKC").trim().replace(/\s+/g, " ") : "";
    // Paycrest answers "OK" where a network can't name the holder, and the human must see a real name.
    if (!ACCOUNT_NAME.test(name) || name.toUpperCase() === "OK") throw new UserError("The bank's answer for this account can't be shown safely. Nothing was sent.");
    return name;
  }

  /** One attempt: a lost answer leaves at most an unfunded order, which expires by itself. */
  async createOrder(body: Record<string, unknown>): Promise<PaycrestOrder> {
    return parseOrder(await this.call("/sender/orders", body));
  }

  async order(id: string): Promise<PaycrestOrder> {
    if (!ORDER_ID.test(id)) throw malformed();
    return parseOrder(await this.call(`/sender/orders/${id}`));
  }
}

let shared: { key: string; client: PaycrestClient } | undefined;

/** One per process: every wallet on the server shares the bank list and Paycrest's rate limit. */
export function sharedPaycrest(apiKey: string): PaycrestClient {
  if (shared?.key !== apiKey) shared = { key: apiKey, client: new PaycrestClient(apiKey) };
  return shared.client;
}

export interface OrderCheck {
  chain: EvmChain;
  wallet: string;
  sendUnits: bigint;
  feeUnits: bigint;
  totalUnits: bigint;
  minKobo: bigint;
  bankCode: string;
  accountNumber: string;
  /** Unix ms. */
  now: number;
}

/**
 * Refuses an order unless it's the payout the human approved, and returns the
 * deposit to make. Paycrest's word for the address can't be proved on-chain:
 * this is the step where Paycrest is trusted.
 */
export function checkOrder(o: PaycrestOrder, c: OrderCheck): { deposit: string; units: bigint; feeUnits: bigint } {
  const refuse = (why: string) => new UserError(`Paycrest's order failed Bitdrum's check (${why}). Nothing was sent.`);
  const network = NETWORKS[c.chain.id]!;
  const p = o.providerAccount;
  if (o.status !== "initiated") throw refuse("it isn't waiting for funds");
  // What an answer leaves out is covered by the deposit details below, which it must state.
  const says = (v: unknown, want: string) => v === undefined || v === null || v === want;
  if (p.network !== network || p.currency !== "USDT" || !says(o.source.currency, "USDT") || !says(o.source.network, network) || !says(o.destination.currency, "NGN")) throw refuse("it isn't this payout");
  if (o.amount !== null && unitsOf(o.amount, c.chain.decimals) !== c.sendUnits) throw refuse("it's for a different amount");
  if (p.memo !== undefined && p.memo !== null && p.memo !== "") throw refuse("its deposit needs a memo");

  const to = (o.destination.recipient ?? {}) as { institution?: unknown; accountIdentifier?: unknown };
  if (to.accountIdentifier !== undefined && to.accountIdentifier !== c.accountNumber) throw refuse("it pays a different bank account");
  if (to.institution !== undefined && to.institution !== c.bankCode) throw refuse("it pays a different bank");
  const sameAddress = (v: unknown, a: string) => typeof v === "string" && v.toLowerCase() === a.toLowerCase();
  if (o.source.refundAddress !== undefined && !sameAddress(o.source.refundAddress, c.wallet)) throw refuse("it refunds to a different wallet");

  if (koboFor(c.sendUnits, c.chain.decimals, o.rate) < c.minKobo) throw refuse("its rate pays less than you approved");
  const feeUnits = unitsOf(o.senderFee, c.chain.decimals);
  if (feeUnits > c.feeUnits) throw refuse("its fee is higher than you approved");
  const units = unitsOf(p.amountToTransfer, c.chain.decimals);
  if (units !== c.sendUnits + feeUnits + unitsOf(o.transactionFee, c.chain.decimals)) throw refuse("its total doesn't add up");
  if (units > c.totalUnits) throw refuse("it costs more than you approved");

  const validUntil = typeof p.validUntil === "string" ? Date.parse(p.validUntil) : NaN;
  if (!Number.isFinite(validUntil) || validUntil < c.now + MIN_ORDER_LIFE_MS) throw refuse("it's about to expire");

  let deposit: string;
  try {
    deposit = getAddress(String(p.receiveAddress).toLowerCase());
  } catch {
    throw refuse("its deposit address is invalid");
  }
  if (deposit === ZeroAddress || deposit === getAddress(c.wallet) || deposit === getAddress(c.chain.usdt)) throw refuse("its deposit address is invalid");
  return { deposit, units, feeUnits };
}

/** Where a payout stands by Paycrest's status. For Naira, `validated` means the bank has been paid. */
export function orderProgress(o: PaycrestOrder, feeUnits: bigint, depositSent: boolean): NairaPayoutProgress {
  if (o.status === "validated" || o.status === "settling" || o.status === "settled") {
    return {
      status: "completed",
      ...(o.amount === null ? {} : { target_kobo: koboFor(unitsOf(o.amount, 18), 18, o.rate).toString() }),
      ...(feeUnits > 0n ? { bitdrum_fee_status: "paid" as const } : {}),
    };
  }
  const returned = !NOTHING.test(o.amountReturned);
  const paid = !NOTHING.test(o.amountPaid);
  if (o.status === "refunded" || (o.status === "expired" && returned)) {
    return { status: "refunded", error: "Paycrest couldn't deliver this payout and returned the USDT to this wallet, minus its fee." };
  }
  if (o.status === "refunding") return { status: "refund_pending", error: "Paycrest couldn't deliver this payout and is returning the USDT to this wallet." };
  if (o.status === "expired") {
    return paid || depositSent
      ? { status: "refund_pending", error: "The USDT reached Paycrest after the order expired. Paycrest returns late deposits to this wallet." }
      : { status: "failed", error: "The order expired before any USDT was sent, so your USDT didn't move." };
  }
  return { status: "processing" };
}

export const isOrderId = (v: unknown): v is string => typeof v === "string" && ORDER_ID.test(v);

/** The hosted user and payout an order belongs to, from its reference. */
export function parseReference(reference: unknown): { userId: string; payoutId: string } | undefined {
  if (typeof reference !== "string") return undefined;
  const m = REFERENCE.exec(reference);
  return m ? { userId: m[1]!, payoutId: m[2]! } : undefined;
}

/** Paycrest signs each webhook's exact bytes with the API secret. */
export function verifyPaycrestSignature(raw: Buffer, signature: unknown, secret: string): boolean {
  if (typeof signature !== "string" || !secret) return false;
  const given = Buffer.from(signature.trim().toLowerCase(), "utf8");
  const expected = Buffer.from(crypto.createHmac("sha256", secret).update(raw).digest("hex"), "utf8");
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

export class PaycrestPayouts implements UsdtNairaApi {
  private readonly pollMs: number;
  private readonly depositWaitMs: number;
  private readonly log?: (msg: string) => void;
  private readonly wallets: "all" | readonly string[];
  private readonly bitdrumFee?: NairaFeePolicy;
  private readonly owner?: string;

  constructor(
    private readonly evm: EvmUsdt,
    private readonly client: PaycrestClient,
    opts: { wallets: "all" | readonly string[]; fee?: NairaFeePolicy; owner?: string; pollMs?: number; depositWaitMs?: number; log?: (msg: string) => void },
  ) {
    this.wallets = opts.wallets;
    this.bitdrumFee = opts.fee;
    this.owner = opts.owner;
    this.pollMs = opts.pollMs ?? 1_500;
    this.depositWaitMs = opts.depositWaitMs ?? DEPOSIT_WAIT_MS;
    this.log = opts.log;
  }

  private place(id: string): EvmChain {
    if (!NETWORKS[id]) throw new UserError("USDT payouts to Nigerian banks run from Celo or BNB Smart Chain.");
    return this.evm.chain(id);
  }

  private allowed(): void {
    if (this.wallets !== "all" && !this.wallets.includes(this.evm.address)) throw new UserError("USDT payouts to Nigerian banks aren't available on this wallet yet.");
  }

  async banks(search?: string): Promise<NairaBank[]> {
    this.allowed();
    return pickBanks(await this.client.banks(), search);
  }

  async findBank(name: string): Promise<NairaBank> {
    this.allowed();
    const asked = name.trim().toLowerCase();
    const matches = pickBanks(await this.client.banks(), name);
    const exact = matches.find((b) => b.name.toLowerCase() === asked);
    if (exact) return exact;
    if (matches.length === 1) return matches[0]!;
    throw new UserError(matches.length ? "Several banks match that name. Call find_usdt_naira_bank and use the full name." : "Paycrest doesn't list a bank by that name. Call find_usdt_naira_bank.");
  }

  async price(input: { chain: string; amount: number }): Promise<NairaRoutePrice> {
    this.allowed();
    const chain = this.place(input.chain);
    const spend = usdtCents(input.amount) * 10n ** BigInt(chain.decimals - 2);
    const [rate, networkFeeUnits] = await Promise.all([this.client.rate(chain, decimalText(spend, chain.decimals)), this.client.networkFee(chain)]);
    const charge = this.bitdrumFee && getAddress(this.bitdrumFee.address) !== this.evm.address ? this.bitdrumFee : undefined;
    const step = 10n ** BigInt(chain.decimals - 2);
    const sendUnits = mostWithFee(spend > networkFeeUnits ? spend - networkFeeUnits : 0n, step, (u) => (charge ? feeInUsdt(charge, u, chain.decimals, rate) : 0n));
    if (sendUnits < MIN_CENTS * step) throw new UserError("After fees this is below Paycrest's smallest payout of 0.50 USDT.");
    const bankKobo = koboFor(sendUnits, chain.decimals, rate);
    return {
      sendUnits,
      sendAmount: Number(formatUnits(sendUnits, chain.decimals)),
      bankKobo,
      providerFee: `${decimalText(networkFeeUnits, chain.decimals)} USDT`,
      bitdrumKobo: charge ? nairaFeeKobo(charge, bankKobo) : 0n,
    };
  }

  async quote(input: UsdtNairaInput): Promise<NairaPayoutQuote> {
    this.allowed();
    const chain = this.place(input.chain);
    if (!BANK_CODE.test(input.bankCode)) throw new UserError("That isn't a bank code. Call find_usdt_naira_bank to get one.");
    if (!ACCOUNT_NUMBER.test(input.accountNumber)) throw new UserError("An account number is 6 to 12 digits.");
    const cents = usdtCents(input.amount);
    if (cents < MIN_CENTS) throw new UserError("Paycrest's smallest payout is 0.50 USDT. Nothing was sent.");
    const sendUnits = cents * 10n ** BigInt(chain.decimals - 2);

    const me = this.evm.address;
    // The wallet that collects the fee doesn't pay it to itself.
    const charge = this.bitdrumFee && getAddress(this.bitdrumFee.address) !== me ? this.bitdrumFee : undefined;
    const [rate, networkFeeUnits] = await Promise.all([this.client.rate(chain, decimalText(sendUnits, chain.decimals)), this.client.networkFee(chain)]);
    const feeUnits = charge ? feeInUsdt(charge, sendUnits, chain.decimals, rate) : 0n;
    const totalUnits = sendUnits + feeUnits + networkFeeUnits;

    // The wallet is checked before the bank, so an unfunded wallet can't be used to look up people's names.
    const rpc = this.evm.rpcFor(chain);
    const [held, holds] = await Promise.all([rpc.tokenBalance(chain.usdt, me), rpc.balance(me)]);
    // BNB Bitdrum sends before the deposit counts as held.
    const native = holds + (input.gasArriving ?? 0n);
    let feeIn: FeeChoice = "native";
    let gas = await this.evm.gasBudget(chain.id, TRANSFER_GAS, "native");
    if (native < gas.maxFee) {
      if (!chain.feeCurrency) throw new UserError(`Not enough ${chain.gas} on ${chain.name} for the network fee. Send a little to ${me}.`);
      feeIn = "usdt";
      gas = await this.evm.gasBudget(chain.id, TRANSFER_GAS, "usdt");
    }
    const scale = 10n ** BigInt(18 - chain.decimals);
    const gasInUsdt = feeIn === "usdt" ? (gas.maxFee + scale - 1n) / scale : 0n;
    if (held < totalUnits + gasInUsdt) {
      const costs = gasInUsdt + networkFeeUnits;
      const spendable = held > costs ? held - costs : 0n;
      const step = 10n ** BigInt(chain.decimals - 2);
      const most = mostWithFee(spendable, step, (u) => (charge ? feeInUsdt(charge, u, chain.decimals, rate) : 0n));
      throw new UserError(`Not enough USDT on ${chain.name}. With fees, the most this wallet can send is ${decimalText(most, chain.decimals)} USDT. Fund ${me} to send more.`);
    }

    const bank = (await this.client.banks()).find((b) => b.code === input.bankCode);
    if (!bank) throw new UserError("Paycrest doesn't list that bank code. Call find_usdt_naira_bank to get one.");
    const accountName = await this.client.accountName(bank.code, input.accountNumber);
    const estimateKobo = koboFor(sendUnits, chain.decimals, rate);
    const minKobo = input.minNaira === undefined ? (estimateKobo * DEFAULT_FLOOR_BPS) / 10_000n : BigInt(Math.round(input.minNaira * 100));
    if (minKobo > estimateKobo) throw new UserError("The minimum can't be more than Paycrest's current quote. Nothing was sent.");
    if (minKobo * 10_000n < estimateKobo * LOWEST_FLOOR_BPS) throw new UserError("That minimum is too low: Bitdrum won't approve a payout worth under half the quote.");

    return {
      chain: chain.id,
      sendUnits,
      minKobo,
      maxFee: gas.maxFee,
      feeUnits,
      feeAsset: gas.feeAsset,
      amountUsd: Number(formatUnits(totalUnits, chain.decimals)),
      recipient: { bankCode: bank.code, bankName: bank.name, accountNumber: input.accountNumber, accountName },
      route: { provider: "paycrest", asset: "USDT", decimals: chain.decimals, totalUnits, estimateKobo },
    };
  }

  /**
   * Runs an approved payout: creates the order, checks it against the
   * approval, then sends the exact deposit once. `note` records each step.
   */
  async execute(id: string, plan: NairaPayoutPlan, to: NairaRecipient, note: (p: NairaPayoutProgress) => void): Promise<NairaPayoutProgress> {
    this.allowed();
    if (!plan.chain || plan.totalUnits === undefined || !plan.feeIn) throw new UserError("This payout's approval is incomplete. Nothing was sent. Quote again.");
    const chain = this.place(plan.chain);
    const me = this.evm.address;
    const fee = plan.feeUnits > 0n ? this.bitdrumFee : undefined;
    const order = await this.client.createOrder({
      amount: decimalText(plan.sendUnits, chain.decimals),
      source: { type: "crypto", currency: "USDT", network: NETWORKS[chain.id], refundAddress: me },
      destination: { type: "fiat", currency: "NGN", recipient: { institution: to.bankCode, accountIdentifier: to.accountNumber, accountName: to.accountName, memo: "Bitdrum payout" } },
      reference: this.owner ? `bd-${this.owner}-${id}` : id,
      ...(fee ? { senderFee: decimalText(plan.feeUnits, chain.decimals), senderFeeAddress: fee.address, transactionFeePayer: "customer" } : {}),
    });
    note({ textile_id: order.id });
    const { deposit, units, feeUnits } = checkOrder(order, {
      chain,
      wallet: me,
      sendUnits: plan.sendUnits,
      feeUnits: fee ? plan.feeUnits : 0n,
      totalUnits: plan.totalUnits,
      minKobo: plan.minKobo,
      bankCode: to.bankCode,
      accountNumber: to.accountNumber,
      now: Date.now(),
    });
    note({ total_units: units.toString(), ...(plan.feeUnits > 0n ? { bitdrum_fee: feeUnits.toString(), ...(feeUnits === 0n ? { bitdrum_fee_status: "waived" as const } : {}) } : {}) });
    // The gas estimate also simulates the transfer: one that would revert stops here, unsigned.
    const q = await this.evm.quote(chain.id, deposit, Number(formatUnits(units, chain.decimals)), plan.maxFee, plan.feeIn);
    if (q.units !== units || q.recipient !== deposit) throw new UserError("Bitdrum couldn't build the exact deposit. Nothing was sent.");
    note({ status: "sending" });
    const sent = await this.evm.sendOrKeep(`${id}-deposit`, q);
    if (sent?.txHash) note({ deposit_tx: sent.txHash });
    return (await this.settle(id, { ...plan, feeUnits }, order.id, this.depositWaitMs)) ?? { status: "sending" };
  }

  /** Where a payout stands. Undefined: its USDT never had a transaction, so it can't have left. */
  async settle(id: string, plan: NairaPayoutPlan, orderId: string | null, waitMs = 0): Promise<NairaPayoutProgress | undefined> {
    const key = `${id}-deposit`;
    if (!this.evm.has(key)) return undefined;
    const s = await this.evm.settled(key, waitMs, this.pollMs);
    const tx = s.txHash ? { deposit_tx: s.txHash } : {};
    const fee = s.feePaid ? { fee_paid: s.feePaid.toString() } : {};
    if (s.status === "failed" && !s.nonceTaken) return { status: "failed", ...tx, ...fee, error: "The USDT transfer didn't go through, so your USDT didn't move." };
    if (s.status === "pending" && !s.nonceTaken) return { status: "sending", ...tx };
    const o = orderId ? await this.client.order(orderId).catch(() => undefined) : undefined;
    if (s.nonceTaken && !(o && !NOTHING.test(o.amountPaid))) {
      // No receipt either way: only Paycrest having the money settles it.
      return s.status === "failed"
        ? { status: "failed", ...tx, error: "Bitdrum can't confirm this USDT transfer: another transaction took its place. Check your USDT balance before sending again." }
        : { status: "sending", ...tx };
    }
    if (!o) return { status: "processing", ...tx, ...fee };
    return { ...orderProgress(o, plan.feeUnits, true), ...tx, ...fee };
  }

  /** Paycrest settles Bitdrum's fee on-chain with the order, so there's no transfer left to make. */
  async collectFee(_id: string, plan: NairaPayoutPlan): Promise<NairaPayoutProgress> {
    return plan.feeUnits > 0n ? { bitdrum_fee_status: "paid" } : {};
  }
}
