import { Interface, ZeroAddress, formatUnits, getAddress } from "ethers";
import { UserError } from "../errors.js";
import type { NairaSender } from "../naira-sender.js";
import type { PageReply } from "../passkey/bridge.js";
import { EVM_CHAINS, type EvmChain } from "./evm-chains.js";
import type { EvmUsdt } from "./evm.js";
import { cappedJson, type MarketPrices } from "./market.js";
import { SWAP_VENUES, swapToken, type SwapToken, type SwapVenue } from "./swap-pairs.js";
import type { NairaBank, NairaFeePolicy, NairaIdentityState, NairaPayoutApi, NairaPayoutInput, NairaPayoutPlan, NairaPayoutProgress, NairaPayoutQuote, NairaRecipient, NairaRouteInput, NairaRoutePrice, NairaRouteQuote } from "./types.js";

/**
 * cNGN to a Nigerian bank account, through Textile's ramp and Busha.
 *
 * Unlike a swap this leg isn't atomic: the wallet sends cNGN to a deposit
 * address and Busha pays the bank. So nothing is booked until the human has
 * approved, the booking is checked against that approval before any cNGN
 * moves, and the send goes through the journal, so it happens at most once.
 *
 * Bank details pass through in memory for one payout and are never stored.
 * The sender's details go to Textile and Busha once per wallet, from a form on
 * the human's page, and are never stored either. Busha then checks their ID on
 * its own page, so documents never reach Bitdrum. Textile's answers are
 * untrusted: its free text never reaches the agent, and names are shown only
 * on the human's page.
 */

const API = "https://api.textilecredit.com/v2/ramp";
const TIMEOUT_MS = 15_000;
/** One Busha call measured 11.5 seconds in November 2026, and a booking makes several in a row. */
const BOOK_TIMEOUT_MS = 60_000;
const RESOLVE_TIMEOUT_MS = 30_000;
const BOOK_ATTEMPTS = 8;
/** Busha's quote for a booking attempt lasts 3 minutes. */
const BOOK_BUDGET_MS = 150_000;
const BOOK_MAX_WAIT_MS = 15_000;
const MAX_BODY = 256 * 1024;
const BANKS_TTL_MS = 15 * 60_000;
const LIMITS_TTL_MS = 5 * 60_000;

/** Gas the fee cap is sized for. A cNGN transfer on BNB Smart Chain used about 74k in November 2026. */
const TRANSFER_GAS = 120_000n;
/** The least the bank may receive unless the human approves less: 97% of the cNGN's face value. */
const DEFAULT_FLOOR_BPS = 9_700n;
/**
 * A payout from USDT is approved before its swap runs: the least the bank may
 * receive is what Busha pays for the least the swap may buy, less this, so a
 * kobo of rounding at Textile doesn't stop it.
 */
const ROUTE_MARGIN_BPS = 50n;
/** Below this a quote is refused outright, whatever minimum was asked for. */
const LOWEST_FLOOR_BPS = 5_000n;
const DEPOSIT_WAIT_MS = 45_000;
/** A status check doesn't wait long for Bitdrum's fee: the next one finishes the job. */
const FEE_WAIT_MS = 10_000;

const ERC20 = new Interface(["function transfer(address to, uint256 amount) returns (bool)"]);
const TRANSFER_ID = /^[\w-]{1,100}$/;
const REQUEST_ID = /^req_[\w-]{4,64}$/;
const BANK_CODE = /^\d{3,6}$/;
const ACCOUNT_NUMBER = /^\d{6,12}$/;
const BANK_NAME = /^[A-Za-z0-9 .,'&()/-]{1,80}$/;
/** It's shown to the human as a name, so it has to look like one. */
const ACCOUNT_NAME = /^[\p{L}\p{M}0-9 .,'&()/-]{2,100}$/u;

const IDENTITY_STATES: readonly string[] = ["unverified", "pending", "verified", "rejected", "expired"];
/** Where Busha's ID check can live: its own sites, or Sumsub, which its API docs show hosting the page. */
const IDENTITY_SITES = ["sumsub.com", "busha.co", "busha.io", "busha.so"];

/**
 * The link if it's safe to send a person there with their ID, else null.
 * Textile's answers are untrusted, and a look-alike here would collect ID documents.
 */
export function identityPageUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  return IDENTITY_SITES.some((s) => url.hostname === s || url.hostname.endsWith(`.${s}`)) ? url.href : null;
}

/** What people call the big banks, against the names providers list. */
const BANK_ALIASES: Record<string, string> = {
  gtbank: "guaranty trust",
  gtb: "guaranty trust",
  gtco: "guaranty trust",
  uba: "united bank for africa",
  firstbank: "first",
  "first bank": "first",
};

export type RampStatus = "AWAITING_FUNDS" | "PROCESSING" | "SENDING" | "COMPLETED" | "FAILED" | "REFUNDED" | "CANCELLED" | "EXPIRED";
const STATUSES: readonly string[] = ["AWAITING_FUNDS", "PROCESSING", "SENDING", "COMPLETED", "FAILED", "REFUNDED", "CANCELLED", "EXPIRED"];

export interface RampTransfer {
  id: string;
  status: RampStatus;
  side: unknown;
  provider: unknown;
  fiat: unknown;
  token: unknown;
  chainId: unknown;
  sandbox: boolean;
  sourceUnits: bigint;
  /** What the bank account receives, in kobo. */
  targetKobo: bigint;
  payIn: unknown;
  payOut: unknown;
  /** Unix ms, when Textile gave one. */
  expiresAt?: number;
}

export type RampProof = { nonce: string; issuedAt: number; signature: string };

/** A refusal in fixed wording. `transient` means the same booking may be sent again. */
class RampError extends UserError {
  /** Textile's own words, for the human's page. Never part of `message`, which can reach the agent. */
  said?: string;
  status?: number;
  /** What Textile asks for when a problem is reported. */
  requestId?: string;

  constructor(
    message: string,
    readonly code: string,
    readonly transient = false,
  ) {
    super(message);
  }
}

/** Provider text, as one short line of plain text for the human's page. */
const plainText = (v: unknown) => (typeof v === "string" ? v.replace(/\p{C}+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 300) : "");

const malformed = () => new UserError("Textile sent an answer Bitdrum couldn't read. Nothing was sent.");

const NEEDS_SENDER = "Busha needs to know who is sending before the first payout from this wallet. Call naira_sender_details: the human fills in a short form on their Bitdrum page. Don't ask for these details in chat. Nothing was sent.";
export const NEEDS_ID_CHECK ="Busha must verify the sender's identity before this payout. Call naira_verify_identity: the human does it on Busha's verification page. Never ask for ID details or photos in chat. Nothing was sent.";

/** Fixed wording by error code: Textile's and Busha's own text never reaches the agent. */
function refusal(status: number, code: unknown): RampError {
  const c = typeof code === "string" ? code : "";
  if (status === 429 || c === "rate_limited") return new RampError("Textile is busy right now. Nothing was sent. Try again in a minute.", "rate_limited");
  if (c === "amount_out_of_range") return new RampError("That amount is outside Busha's payout limits. Nothing was sent.", c);
  if (c === "provider_refused") return new RampError("Busha refused this payout. Nothing was sent. Check the bank and account number.", c);
  if (c === "ramp_customer_required") return new RampError("Busha needs the sender's details first. Call naira_sender_details, and don't ask for them in chat. Nothing was sent.", c);
  if (c === "kyc_required") return new RampError(NEEDS_ID_CHECK, c);
  if (c === "quote_drift" || c === "quote_expired") return new RampError("Busha's price changed. Nothing was sent. Quote again.", c);
  if (status === 401 || status === 403) return new RampError("Textile refused this payout request. Nothing was sent.", c || "forbidden");
  if (status >= 500) return new RampError("Textile or Busha couldn't complete this right now. Nothing was sent. Try again in a few minutes.", c || "unavailable", true);
  return new RampError("Textile refused this payout request. Nothing was sent.", c || "invalid_request");
}

/** A decimal string to base units, cutting anything past `decimals`, so a floor check can only err low. */
function decimalUnits(v: unknown, decimals: number): bigint {
  if (typeof v !== "string" || !/^\d{1,15}(\.\d{1,18})?$/.test(v)) throw malformed();
  const [whole, fraction = ""] = v.split(".");
  return BigInt(whole + fraction.slice(0, decimals).padEnd(decimals, "0"));
}

function parseTransfer(raw: unknown): RampTransfer {
  const t = raw as Record<string, unknown> | null | undefined;
  if (!t || typeof t !== "object" || typeof t.id !== "string" || !TRANSFER_ID.test(t.id) || !STATUSES.includes(String(t.status))) throw malformed();
  const expiresAt = typeof t.expiresAt === "string" ? Date.parse(t.expiresAt) : NaN;
  return {
    id: t.id,
    status: t.status as RampStatus,
    side: t.side,
    provider: t.provider,
    fiat: t.fiat,
    token: t.token,
    chainId: t.chainId,
    sandbox: t.sandbox === true,
    sourceUnits: decimalUnits(t.sourceAmount, 6),
    targetKobo: decimalUnits(t.targetAmount, 2),
    payIn: t.payIn,
    payOut: t.payOut,
    ...(Number.isFinite(expiresAt) ? { expiresAt } : {}),
  };
}

export class RampClient {
  private banksCache?: { at: number; banks: NairaBank[] };
  private limitsCache?: { at: number; chainId: number; min: bigint; max: bigint | null };

  constructor(
    private readonly apiKey: string,
    // Looked up per call, so requests go through the egress guard around the global fetch.
    private readonly doFetch: typeof fetch = (...args) => fetch(...args),
    private readonly retryMs = 1_500,
  ) {}

  private async call(path: string, body?: unknown, timeoutMs = TIMEOUT_MS): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.doFetch(`${API}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${this.apiKey}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // The key goes to this one host and is never carried across a redirect.
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new RampError("Couldn't reach Textile. Nothing was sent. Try again in a minute.", "unreachable", true);
    }
    let json: unknown;
    try {
      json = await cappedJson(res, MAX_BODY);
    } catch {
      throw malformed();
    }
    if (!res.ok) {
      const e = (json as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
      const id = (e as { request_id?: unknown } | undefined)?.request_id ?? res.headers.get("x-request-id");
      throw Object.assign(refusal(res.status, e?.code), {
        said: plainText(e?.message),
        status: res.status,
        ...(typeof id === "string" && REQUEST_ID.test(id) ? { requestId: id } : {}),
      });
    }
    if (!json || typeof json !== "object") throw malformed();
    return json as Record<string, unknown>;
  }

  /** The banks Busha pays out to. */
  async banks(): Promise<NairaBank[]> {
    if (this.banksCache && Date.now() - this.banksCache.at < BANKS_TTL_MS) return this.banksCache.banks;
    const d = await this.call("/banks?provider=busha");
    if (!Array.isArray(d.banks)) throw malformed();
    const banks = (d.banks as Array<{ code?: unknown; name?: unknown }>).flatMap((b) =>
      typeof b?.code === "string" && BANK_CODE.test(b.code) && typeof b.name === "string" && BANK_NAME.test(b.name) ? [{ code: b.code, name: b.name }] : [],
    );
    if (banks.length === 0) throw malformed();
    this.banksCache = { at: Date.now(), banks };
    return banks;
  }

  /** How much one payout can move from this chain, read live: Textile says these change without notice. */
  async limits(chainId: number): Promise<{ min: bigint; max: bigint | null }> {
    const hit = this.limitsCache;
    if (hit && hit.chainId === chainId && Date.now() - hit.at < LIMITS_TTL_MS) return { min: hit.min, max: hit.max };
    const d = await this.call(`/providers?fiat=NGN&token=CNGN&chainId=${chainId}&side=sell`);
    const list = (Array.isArray(d.providers) ? d.providers : []) as Array<{ provider?: unknown; sides?: unknown; chainIds?: unknown; limits?: unknown }>;
    const busha = list.find((p) => p?.provider === "busha");
    if (!busha || !Array.isArray(busha.sides) || !busha.sides.includes("sell") || !Array.isArray(busha.chainIds) || !busha.chainIds.includes(chainId)) {
      throw new UserError("Busha isn't paying out from BNB Smart Chain right now. Nothing was sent.");
    }
    const entry = (Array.isArray(busha.limits) ? busha.limits : []).find((l: { chainId?: unknown; currency?: unknown }) => l?.chainId === chainId && l?.currency === "CNGN") as { min?: unknown; max?: unknown } | undefined;
    const min = entry?.min === undefined || entry.min === null ? 0n : decimalUnits(entry.min, 6);
    const max = entry?.max === undefined || entry.max === null ? null : decimalUnits(entry.max, 6);
    this.limitsCache = { at: Date.now(), chainId, min, max };
    return { min, max };
  }

  /** The name on an account, as the bank has it. */
  async resolve(bankCode: string, accountNumber: string): Promise<string> {
    let d: Record<string, unknown>;
    try {
      d = await this.call("/banks/resolve", { provider: "busha", bankCode, accountNumber }, RESOLVE_TIMEOUT_MS);
    } catch (err) {
      if (err instanceof RampError && err.code === "provider_refused") throw new UserError("That bank doesn't recognise this account number. Nothing was sent.");
      throw err;
    }
    const name = typeof d.accountName === "string" ? d.accountName.normalize("NFKC").trim().replace(/\s+/g, " ") : "";
    if (!ACCOUNT_NAME.test(name)) throw new UserError("The bank's answer for this account can't be shown safely. Nothing was sent.");
    return name;
  }

  /** Whether Busha holds a profile for this wallet. Textile's answer names the person, so only the yes or no is kept. */
  async customerRegistered(wallet: string, chainId: number, proof: RampProof): Promise<boolean> {
    const d = await this.call("/customers/details", { provider: "busha", wallet, chainId, proof });
    return (d.details as { registered?: unknown } | null | undefined)?.registered === true;
  }

  /** Registers the person behind a wallet. Returns Busha's reason if it didn't open a profile. */
  async registerCustomer(wallet: string, chainId: number, proof: RampProof, s: NairaSender): Promise<string | undefined> {
    const d = await this.call(
      "/customers",
      {
        provider: "busha",
        wallet,
        chainId,
        proof,
        acceptedTerms: s.acceptedTerms,
        firstName: s.firstName,
        lastName: s.lastName,
        email: s.email,
        phone: s.phone,
        birthDate: s.birthDate,
        address: { line1: s.line1, ...(s.line2 ? { line2: s.line2 } : {}), city: s.city, state: s.state, postalCode: s.postalCode },
      },
      BOOK_TIMEOUT_MS,
    );
    const c = d.customer as { hasProviderCustomer?: unknown; rejectionReason?: unknown } | null | undefined;
    if (!c || typeof c !== "object") throw malformed();
    if (c.hasProviderCustomer === true) return undefined;
    return plainText(c.rejectionReason) || "Busha didn't accept these details. Check them and try again.";
  }

  /** Where Busha's review of this wallet's person stands. Null: Textile has no record of them. */
  async identity(wallet: string, chainId: number, proof: RampProof): Promise<{ state: NairaIdentityState; reasons: string[] } | null> {
    const d = await this.call("/customers/kyc/status", { provider: "busha", wallet, chainId, proof, fiat: "NGN" }, RESOLVE_TIMEOUT_MS);
    if (d.kyc === null) return null;
    const k = d.kyc as { state?: unknown; rejectionReasons?: unknown } | undefined;
    if (!k || typeof k !== "object" || !IDENTITY_STATES.includes(String(k.state))) throw malformed();
    const reasons = Array.isArray(k.rejectionReasons) ? k.rejectionReasons.map(plainText).filter(Boolean).slice(0, 5) : [];
    return { state: k.state as NairaIdentityState, reasons };
  }

  /** A link to Busha's verification page for this person. It can act for them, so it goes only to their own page. */
  async identityLink(wallet: string, chainId: number, proof: RampProof): Promise<string> {
    const d = await this.call("/customers/kyc/link", { provider: "busha", wallet, chainId, proof }, RESOLVE_TIMEOUT_MS);
    const url = identityPageUrl(d.url);
    if (url) return url;
    let site = "";
    try {
      site = new URL(String(d.url)).hostname;
    } catch {}
    throw Object.assign(new RampError("Textile's verification link failed Bitdrum's check. Nothing was sent.", "untrusted_link"), {
      said: `Textile's verification link goes to ${site || "an unreadable address"}, which Bitdrum doesn't recognise as Busha's, so it wasn't opened. Please tell the Bitdrum team that name.`,
    });
  }

  /**
   * Books one payout. A lost answer is retried under the same intent key,
   * which returns the booking that exists instead of making a second one.
   * Textile answers 502 while the first try is still running at Busha, so
   * this keeps asking, further apart, for as long as Busha's quote can last.
   */
  async book(body: Record<string, unknown>, proof: () => Promise<RampProof>): Promise<RampTransfer> {
    const started = Date.now();
    for (let attempt = 1; ; attempt++) {
      try {
        const d = await this.call("/transfers", { ...body, proof: await proof() }, BOOK_TIMEOUT_MS);
        return parseTransfer(d.transfer);
      } catch (err) {
        if (!(err instanceof RampError) || !err.transient || attempt >= BOOK_ATTEMPTS || Date.now() - started >= BOOK_BUDGET_MS) throw err;
        await new Promise((r) => setTimeout(r, Math.min(this.retryMs * 2 ** (attempt - 1), BOOK_MAX_WAIT_MS)));
      }
    }
  }

  /** A transfer read back by the wallet that made it, so no claim token has to be stored. */
  async read(id: string, wallet: string, chainId: number, proof: RampProof): Promise<{ transfer: RampTransfer; retryIds: string[] }> {
    if (!TRANSFER_ID.test(id)) throw malformed();
    const d = await this.call(`/transfers/${id}/wallet`, { wallet, chainId, proof });
    const raw = d.retryIds ?? (d.transfer as { retryIds?: unknown } | undefined)?.retryIds;
    return {
      transfer: parseTransfer(d.transfer),
      retryIds: Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string" && TRANSFER_ID.test(x)) : [],
    };
  }
}

let shared: { key: string; client: RampClient } | undefined;

/** One per process: every wallet on the server shares Textile's per-IP limit, and its bank list is the same for all. */
export function sharedRamp(apiKey: string): RampClient {
  if (shared?.key !== apiKey) shared = { key: apiKey, client: new RampClient(apiKey) };
  return shared.client;
}

export interface BookingCheck {
  chainId: number;
  sendUnits: bigint;
  wallet: string;
  /** Addresses cNGN must never be sent to: this wallet and the contracts Bitdrum knows. */
  notDeposits: string[];
  accountNumber: string;
  /** Unix ms. */
  now: number;
}

/**
 * Refuses a booking unless it's the payout the human approved, and returns
 * the deposit address to send to. Textile's word for that address can't be
 * proved on-chain: this is the step where Textile and Busha are trusted.
 */
export function checkBooking(t: RampTransfer, c: BookingCheck): string {
  const refuse = (why: string) => new UserError(`Textile's booking failed Bitdrum's check (${why}). Nothing was sent.`);
  if (t.sandbox) throw refuse("it's a test booking");
  if (t.side !== "sell" || t.provider !== "busha" || t.fiat !== "NGN" || t.token !== "CNGN" || t.chainId !== c.chainId) throw refuse("it isn't this payout");
  if (t.status !== "AWAITING_FUNDS") throw refuse("it isn't waiting for funds");
  if (t.sourceUnits !== c.sendUnits) throw refuse("it's for a different amount");
  if (t.expiresAt !== undefined && t.expiresAt <= c.now) throw refuse("it has already expired");

  const out = t.payOut as { account_number?: unknown; accountNumber?: unknown; recipient_details?: { account_number?: unknown } } | null | undefined;
  const shown = out?.recipient_details?.account_number ?? out?.account_number ?? out?.accountNumber;
  if (typeof shown === "string") {
    // Full, or cut to its last digits on Textile's summary views.
    const digits = shown.replace(/\D/g, "");
    if (digits.length < 4 || !c.accountNumber.endsWith(digits)) throw refuse("it pays a different bank account");
  }

  const p = t.payIn as { type?: unknown; address?: unknown; network?: unknown } | null | undefined;
  if (p?.type !== "address" || typeof p.address !== "string" || String(p.network).toUpperCase() !== "BSC") throw refuse("its deposit details aren't for this network");
  let to: string;
  try {
    to = getAddress(p.address.toLowerCase());
  } catch {
    throw refuse("its deposit address is invalid");
  }
  if (to === ZeroAddress || to === getAddress(c.wallet) || c.notDeposits.some((a) => to === getAddress(a))) throw refuse("its deposit address is invalid");
  return to;
}

const BUSHA_QUOTES = "https://api.busha.io/v1/quotes/unauthenticated";
/** That public endpoint is rate limited, and its cNGN rate is fixed. */
const BUSHA_RATE_TTL_MS = 60_000;
/** Busha's fixed Naira bank transfer fee, from its API docs. With its rate it matched a real payout to the kobo in November 2026. */
const BUSHA_TRANSFER_FEE_KOBO = 10_750n;
let bushaRateCache: { at: number; rate: string } | undefined;

/** Naira per cNGN, from Busha's public quote. It needs no key, carries no personal data and books nothing. */
export async function bushaSellRate(doFetch: typeof fetch = (...args) => fetch(...args)): Promise<string> {
  if (bushaRateCache && Date.now() - bushaRateCache.at < BUSHA_RATE_TTL_MS) return bushaRateCache.rate;
  const unavailable = () => new UserError("Busha's price isn't available right now.");
  let json: unknown;
  try {
    const res = await doFetch(BUSHA_QUOTES, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ source_currency: "CNGN", target_currency: "NGN", source_amount: "1000" }),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw unavailable();
    json = await cappedJson(res, MAX_BODY);
  } catch {
    throw unavailable();
  }
  const rate = (json as { data?: { rate?: { rate?: unknown } } } | null | undefined)?.data?.rate?.rate;
  if (typeof rate !== "string" || !/^\d(\.\d{1,8})?$/.test(rate) || Number(rate) < 0.9 || Number(rate) > 1.1) throw unavailable();
  bushaRateCache = { at: Date.now(), rate };
  return rate;
}

/** What Busha pays a bank for this much cNGN: its rate, cut to the kobo, less its transfer fee. */
export function bushaBankKobo(cngnUnits: bigint, rate: string): bigint {
  const gross = (cngnUnits * decimalUnits(rate, 8)) / 10n ** 12n;
  return gross > BUSHA_TRANSFER_FEE_KOBO ? gross - BUSHA_TRANSFER_FEE_KOBO : 0n;
}

/** Busha's charges in words: its fixed transfer fee, and its rate's distance from face value. */
function bushaFeeText(rate: string): string {
  const spread = Math.round((1 - Number(rate)) * 10_000) / 100;
  return `${naira(BUSHA_TRANSFER_FEE_KOBO)} transfer fee${spread > 0 ? ` and ${spread}% on the rate` : ""}`;
}

/** A gas-coin amount to 3 significant digits, with no exponent. */
const gasText = (units: bigint) => new Intl.NumberFormat("en-US", { maximumSignificantDigits: 3, useGrouping: false, maximumFractionDigits: 20 }).format(Number(formatUnits(units, 18)));

/** Bitdrum's fee on a payout worth this many kobo: the percentage, rounded down, held between the minimum and the cap. */
export function nairaFeeKobo(fee: NairaFeePolicy, payoutKobo: bigint): bigint {
  const share = (payoutKobo * BigInt(fee.bps)) / 10_000n;
  const min = BigInt(fee.minKobo);
  const max = BigInt(fee.maxKobo);
  return share < min ? min : share > max ? max : share;
}

/** The most that fits in `held` with its fee on top, in whole `step`s. */
export function mostWithFee(held: bigint, step: bigint, feeFor: (units: bigint) => bigint): bigint {
  let low = 0n;
  let high = held / step;
  while (low < high) {
    const mid = (low + high + 1n) / 2n;
    if (mid * step + feeFor(mid * step) <= held) low = mid;
    else high = mid - 1n;
  }
  return low * step;
}

/** Bitdrum's fee in cNGN, which is worth one Naira at face value. */
const feeInCngn = (fee: NairaFeePolicy, sendUnits: bigint) => nairaFeeKobo(fee, sendUnits / 10_000n) * 10_000n;

function cngnUnits(amount: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0) throw new UserError("A payout amount must be positive.");
  const cents = Math.round(amount * 100);
  if (!Number.isSafeInteger(cents) || Math.abs(cents / 100 - amount) > 1e-9) throw new UserError("A payout amount can have at most two decimal places.");
  return BigInt(cents) * 10_000n;
}

/** Base units back to the decimal string Textile takes. */
function amountText(units: bigint): string {
  const whole = units / 1_000_000n;
  const cents = (units % 1_000_000n) / 10_000n;
  return cents === 0n ? whole.toString() : `${whole}.${cents.toString().padStart(2, "0")}`;
}

const naira = (kobo: bigint) => {
  const cents = kobo % 100n;
  return `₦${(kobo / 100n).toLocaleString("en-US")}${cents === 0n ? "" : `.${cents.toString().padStart(2, "0")}`}`;
};

/** Where a payout stands once its cNGN has left, by Textile's status. FAILED and EXPIRED can still change. */
const LOCAL_STATUS: Record<RampStatus, NonNullable<NairaPayoutProgress["status"]>> = {
  AWAITING_FUNDS: "processing",
  PROCESSING: "processing",
  SENDING: "processing",
  EXPIRED: "processing",
  COMPLETED: "completed",
  FAILED: "refund_pending",
  REFUNDED: "refunded",
  CANCELLED: "cancelled",
};
const STATUS_NOTE: Partial<Record<RampStatus, string>> = {
  FAILED: "Busha couldn't deliver this payout. The cNGN went to Textile's deposit address for this transfer, so Textile holds it, not Busha and not this wallet. Textile should return it to this wallet; if it doesn't, contact Textile with the transfer id and the transaction hash.",
  REFUNDED: "Busha couldn't deliver this payout and Textile returned the cNGN to this wallet.",
  CANCELLED: "Busha cancelled this payout after the cNGN was sent. The cNGN went to Textile's deposit address for this transfer, so Textile holds it now, not Busha and not this wallet. Ask Textile (not Busha) to complete the payout or return the cNGN to this wallet, with the transfer id and the transaction hash. Don't start a new withdrawal for it: that would send the money again.",
};

/** Banks matching what someone typed, including the short names people use. */
export function pickBanks(all: NairaBank[], search?: string): NairaBank[] {
  const asked = search?.trim().toLowerCase().replace(/\s+/g, " ");
  if (!asked) return all.slice(0, 25);
  const q = BANK_ALIASES[asked] ?? asked;
  return all.filter((b) => b.name.toLowerCase().includes(q)).slice(0, 25);
}

export class NairaPayouts implements NairaPayoutApi {
  private readonly pollMs: number;
  private readonly depositWaitMs: number;
  private readonly log?: (msg: string) => void;
  private readonly bitdrumFee?: NairaFeePolicy;
  private readonly bushaRate: () => Promise<string>;
  /** A yes from Textile. A no is always asked again. */
  private senderOnFile = false;
  /** A yes from Busha's ID check, dropped if a booking says otherwise. */
  private identityClear = false;
  /** Busha's reasons for its last no, for the human's page. */
  private identityReasons: string[] = [];

  constructor(
    private readonly evm: EvmUsdt,
    private readonly ramp: RampClient,
    private readonly market: Pick<MarketPrices, "rate">,
    opts: { pollMs?: number; depositWaitMs?: number; log?: (msg: string) => void; fee?: NairaFeePolicy; bushaRate?: () => Promise<string> } = {},
  ) {
    this.pollMs = opts.pollMs ?? 1_500;
    this.depositWaitMs = opts.depositWaitMs ?? DEPOSIT_WAIT_MS;
    this.log = opts.log;
    this.bitdrumFee = opts.fee;
    this.bushaRate = opts.bushaRate ?? (() => bushaSellRate());
  }

  private place(): { chain: EvmChain; venue: SwapVenue; cngn: SwapToken; usdt: SwapToken } {
    const venue = SWAP_VENUES.bsc!;
    const chain = this.evm.chains.find((c) => c.id === venue.chain);
    if (!chain) throw new UserError("Naira payouts run from BNB Smart Chain, which isn't enabled on this server.");
    return { chain, venue, cngn: swapToken(venue, "cNGN")!, usdt: swapToken(venue, "USDT")! };
  }

  async banks(search?: string): Promise<NairaBank[]> {
    return pickBanks(await this.ramp.banks(), search);
  }

  async senderRegistered(): Promise<boolean> {
    if (this.senderOnFile) return true;
    const { chain } = this.place();
    this.senderOnFile = await this.ramp.customerRegistered(this.evm.address, chain.chainId, await this.evm.takerControlProof(chain.chainId));
    return this.senderOnFile;
  }

  async registerSender(details: NairaSender): Promise<string | undefined> {
    const { chain } = this.place();
    const proof = await this.evm.takerControlProof(chain.chainId);
    let refused: string | undefined;
    try {
      refused = await this.ramp.registerCustomer(this.evm.address, chain.chainId, proof, details);
    } catch (err) {
      if (!(err instanceof RampError)) throw err;
      if (err.transient || err.code === "rate_limited") return "Textile is busy right now. Your details weren't saved. Try again in a minute.";
      return err.said || "Textile wouldn't accept these details. Check them and try again.";
    }
    this.senderOnFile = refused === undefined;
    return refused;
  }

  /** Bitdrum's fee, unless this is the wallet that collects it: it doesn't pay itself. */
  private charge(): NairaFeePolicy | undefined {
    return this.bitdrumFee && getAddress(this.bitdrumFee.address) !== getAddress(this.evm.address) ? this.bitdrumFee : undefined;
  }

  async priceFromCngn(cngnUnits: bigint): Promise<NairaRoutePrice> {
    const { chain } = this.place();
    const [rate, limits] = await Promise.all([this.bushaRate(), this.ramp.limits(chain.chainId)]);
    const charge = this.charge();
    const { sendUnits } = this.splitFee(cngnUnits);
    if (sendUnits < limits.min) throw new UserError(`After fees this is below Busha's smallest payout of ${amountText(limits.min)} cNGN.`);
    const bankKobo = bushaBankKobo(sendUnits, rate);
    if (bankKobo <= 0n) throw new UserError("Busha's transfer fee would take all of this payout.");
    return {
      sendUnits,
      sendAmount: Number(sendUnits) / 1e6,
      bankKobo,
      providerFee: bushaFeeText(rate),
      bitdrumKobo: charge ? nairaFeeKobo(charge, sendUnits / 10_000n) : 0n,
    };
  }

  async findBank(name: string): Promise<NairaBank> {
    const asked = name.trim().toLowerCase().replace(/\s+/g, " ");
    const matches = pickBanks(await this.ramp.banks(), name);
    const exact = matches.find((b) => b.name.toLowerCase() === asked);
    if (exact) return exact;
    if (matches.length === 1) return matches[0]!;
    throw new UserError(matches.length ? "Several banks match that name. Call find_naira_bank and use the full name." : "Busha doesn't list a bank by that name. Call find_naira_bank.");
  }

  splitFee(cngnUnits: bigint): { sendUnits: bigint; feeUnits: bigint } {
    const charge = this.charge();
    const sendUnits = mostWithFee(cngnUnits, 10_000n, (u) => (charge ? feeInCngn(charge, u) : 0n));
    return { sendUnits, feeUnits: charge ? feeInCngn(charge, sendUnits) : 0n };
  }

  /**
   * A payout whose cNGN a swap will buy: priced on what the swap should buy,
   * with the least the bank may receive set by the least it may buy. The
   * account and Busha's checks are the same as a payout's from cNGN.
   */
  async quoteRoute(input: NairaRouteInput): Promise<NairaRouteQuote> {
    const { chain } = this.place();
    if (!BANK_CODE.test(input.bankCode)) throw new UserError("That isn't a bank code. Call find_naira_bank to get one.");
    if (!ACCOUNT_NUMBER.test(input.accountNumber)) throw new UserError("An account number is 6 to 12 digits.");
    if (input.minCngnUnits <= 0n || input.minCngnUnits > input.cngnUnits) throw new UserError("The swap's price couldn't be read. Nothing was sent. Try again.");
    const expected = this.splitFee(input.cngnUnits);
    const least = this.splitFee(input.minCngnUnits);
    const [rate, limits] = await Promise.all([this.bushaRate(), this.ramp.limits(chain.chainId)]);
    if (least.sendUnits < limits.min) throw new UserError(`After fees this is below Busha's smallest payout of ${amountText(limits.min)} cNGN. Send more. Nothing was sent.`);
    if (limits.max !== null && expected.sendUnits > limits.max) throw new UserError(`Busha pays out at most ${amountText(limits.max)} cNGN at a time. Send less. Nothing was sent.`);
    const estimateKobo = bushaBankKobo(expected.sendUnits, rate);
    let minKobo = (bushaBankKobo(least.sendUnits, rate) * (10_000n - ROUTE_MARGIN_BPS)) / 10_000n;
    if (minKobo <= 0n) throw new UserError("Busha's transfer fee would take all of this payout. Send more. Nothing was sent.");
    if (input.minNaira !== undefined) {
      minKobo = BigInt(Math.round(input.minNaira * 100));
      if (minKobo > estimateKobo) throw new UserError(`The minimum can't be more than the ${naira(estimateKobo)} the bank should get.`);
      if (minKobo * 10_000n < (least.sendUnits / 10_000n) * LOWEST_FLOOR_BPS) throw new UserError("That minimum is too low: Bitdrum won't approve a payout worth under half its face value.");
    }

    // The wallet is checked before the bank, so an unfunded wallet can't be used to look up people's names.
    const me = this.evm.address;
    const transfers = expected.feeUnits > 0n ? 2n : 1n;
    const [native, fee] = await Promise.all([this.evm.rpcFor(chain).balance(me), this.evm.gasBudget(chain.id, TRANSFER_GAS, "native")]);
    const needed = input.gasBefore + fee.maxFee * transfers;
    if (native + input.gasArriving < needed) {
      throw new UserError(
        `Not enough ${chain.gas} on ${chain.name} for the network fees: the swap and the payout can cost up to ${gasText(needed)} ${chain.gas}` +
          `${input.gasArriving > 0n ? `, and the move brings about ${gasText(input.gasArriving)} ${chain.gas}` : ""}. Send a little ${chain.gas} to ${me} on ${chain.name}. Nothing was sent.`,
      );
    }
    if (!(await this.senderRegistered())) throw new UserError(NEEDS_SENDER);
    if ((await this.identityState()) !== "verified") throw new UserError(NEEDS_ID_CHECK);
    const bank = (await this.ramp.banks()).find((b) => b.code === input.bankCode);
    if (!bank) throw new UserError("Busha doesn't list that bank code. Call find_naira_bank to get one.");
    const accountName = await this.ramp.resolve(bank.code, input.accountNumber);
    const charge = this.charge();
    return {
      chain: chain.id,
      sendUnits: expected.sendUnits,
      feeUnits: expected.feeUnits,
      estimateKobo,
      minKobo,
      maxFee: fee.maxFee,
      feeAsset: fee.feeAsset,
      providerFee: bushaFeeText(rate),
      bitdrumKobo: charge ? nairaFeeKobo(charge, expected.sendUnits / 10_000n) : 0n,
      recipient: { bankCode: bank.code, bankName: bank.name, accountNumber: input.accountNumber, accountName },
    };
  }

  async identityState(): Promise<NairaIdentityState | null> {
    if (this.identityClear) return "verified";
    const { chain } = this.place();
    const kyc = await this.ramp.identity(this.evm.address, chain.chainId, await this.evm.takerControlProof(chain.chainId));
    if (!kyc) this.senderOnFile = false;
    this.identityClear = kyc?.state === "verified";
    this.identityReasons = kyc?.reasons ?? [];
    return kyc?.state ?? null;
  }

  async identityPage(): Promise<PageReply | string> {
    const { chain } = this.place();
    try {
      const open = await this.ramp.identityLink(this.evm.address, chain.chainId, await this.evm.takerControlProof(chain.chainId));
      return { open, notes: this.identityReasons };
    } catch (err) {
      if (!(err instanceof RampError)) throw err;
      if (err.transient || err.code === "rate_limited") return "Textile is busy right now. Try again in a minute.";
      return err.said || "Textile couldn't open Busha's verification page. Try again in a few minutes.";
    }
  }

  async quote(input: NairaPayoutInput): Promise<NairaPayoutQuote> {
    const { chain, venue, cngn, usdt } = this.place();
    if (!BANK_CODE.test(input.bankCode)) throw new UserError("That isn't a bank code. Call find_naira_bank to get one.");
    if (!ACCOUNT_NUMBER.test(input.accountNumber)) throw new UserError("An account number is 6 to 12 digits.");
    const sendUnits = cngnUnits(input.amount);
    const limits = await this.ramp.limits(chain.chainId);
    if (sendUnits < limits.min || (limits.max !== null && sendUnits > limits.max)) {
      throw new UserError(`Busha pays out from ${amountText(limits.min)} cNGN${limits.max === null ? "" : ` to ${amountText(limits.max)} cNGN`}. Nothing was sent.`);
    }
    const face = sendUnits / 10_000n; // 1 cNGN is 100 kobo at face value
    const minKobo = input.minNaira === undefined ? (face * DEFAULT_FLOOR_BPS) / 10_000n : BigInt(Math.round(input.minNaira * 100));
    if (minKobo > face) throw new UserError("The minimum can't be more than the amount sent.");
    if (minKobo * 10_000n < face * LOWEST_FLOOR_BPS) throw new UserError("That minimum is too low: Bitdrum won't approve a payout worth under half its face value.");

    // The wallet is checked before the bank, so an unfunded wallet can't be used to look up people's names.
    const rpc = this.evm.rpcFor(chain);
    const me = this.evm.address;
    // The wallet that collects the fee doesn't pay it to itself.
    const charge = this.charge();
    const feeUnits = charge ? feeInCngn(charge, sendUnits) : 0n;
    const [held, native] = await Promise.all([rpc.tokenBalance(cngn.address, me), rpc.balance(me)]);
    if (held < sendUnits + feeUnits) {
      const most = charge ? `With Bitdrum's fee, the most this wallet can send is ${amountText(mostWithFee(held, 10_000n, (u) => feeInCngn(charge, u)))} cNGN. ` : "";
      throw new UserError(`Not enough cNGN on ${chain.name}. ${most}Swap some USDT to cNGN or fund ${me}.`);
    }
    const fee = await this.evm.gasBudget(chain.id, TRANSFER_GAS, "native");
    // The fee is its own transaction, so it needs its own gas.
    if (native < fee.maxFee * (feeUnits > 0n ? 2n : 1n)) throw new UserError(`Not enough ${chain.gas} on ${chain.name} for the network fee. Send a little to ${me}.`);
    if (!(await this.senderRegistered())) throw new UserError(NEEDS_SENDER);
    if ((await this.identityState()) !== "verified") throw new UserError(NEEDS_ID_CHECK);

    const bank = (await this.ramp.banks()).find((b) => b.code === input.bankCode);
    if (!bank) throw new UserError("Busha doesn't list that bank code. Call find_naira_bank to get one.");
    const [accountName, price] = await Promise.all([this.ramp.resolve(bank.code, input.accountNumber), this.market.rate(venue, cngn, usdt)]);
    return {
      chain: chain.id,
      sendUnits,
      minKobo,
      maxFee: fee.maxFee,
      feeUnits,
      feeAsset: fee.feeAsset,
      amountUsd: (Number(sendUnits + feeUnits) / 1e6) * price.rate,
      recipient: { bankCode: bank.code, bankName: bank.name, accountNumber: input.accountNumber, accountName },
    };
  }

  /**
   * Runs an approved payout: books it, checks the booking against the
   * approval, then sends the cNGN once. `note` records each step as it happens.
   */
  async execute(id: string, plan: NairaPayoutPlan, to: NairaRecipient, note: (p: NairaPayoutProgress) => void): Promise<NairaPayoutProgress> {
    const { chain, venue, cngn } = this.place();
    const me = this.evm.address;
    let t: RampTransfer;
    try {
      t = await this.ramp.book(
        {
          provider: "busha",
          side: "sell",
          fiat: "NGN",
          token: "CNGN",
          chainId: chain.chainId,
          amount: amountText(plan.sendUnits),
          wallet: me,
          intentKey: id,
          // The human accepted Busha's terms on the approval screen for this payout.
          acceptedTerms: true,
          payout: { bankCode: to.bankCode, accountNumber: to.accountNumber, accountName: to.accountName },
        },
        () => this.evm.takerControlProof(chain.chainId),
      );
    } catch (err) {
      if (err instanceof RampError) {
        // Codes and references only: Textile's sentences can quote a person's details.
        this.log?.(`payout ${id}: Textile answered ${err.status ?? "nothing"} (${err.code.replace(/[^\w-]/g, "").slice(0, 40)})${err.requestId ? `, request ${err.requestId}` : ""}`);
        // Busha no longer has the profile or its clearance: the next quote asks Textile instead of trusting the remembered yes.
        if (err.code === "ramp_customer_required") this.senderOnFile = false;
        if (err.code === "ramp_customer_required" || err.code === "kyc_required") this.identityClear = false;
        if (err.transient && err.requestId) throw new UserError(`${err.message} If it keeps happening, give Textile this reference: ${err.requestId}.`);
      }
      throw err;
    }
    note({ textile_id: t.id, target_kobo: t.targetKobo.toString() });
    if (t.targetKobo < plan.minKobo) {
      const offered = `${t.targetKobo / 100n}${t.targetKobo % 100n === 0n ? "" : `.${(t.targetKobo % 100n).toString().padStart(2, "0")}`}`;
      throw new UserError(`Busha would pay ${naira(t.targetKobo)}, below the ${naira(plan.minKobo)} you approved. Nothing was sent. If that's acceptable, quote again with min_naira ${offered}.`);
    }
    const deposit = checkBooking(t, { chainId: chain.chainId, sendUnits: plan.sendUnits, wallet: me, notDeposits: [...venue.tokens.map((x) => x.address), venue.reactor, venue.validator, venue.feeController], accountNumber: to.accountNumber, now: Date.now() });

    const key = `${id}-deposit`;
    // The gas estimate also simulates the transfer: one that would revert stops here, unsigned.
    const q = await this.evm.quoteCall(chain.id, cngn.address, ERC20.encodeFunctionData("transfer", [deposit, plan.sendUnits]), "native", plan.maxFee);
    note({ status: "sending" });
    const sent = await this.evm.sendOrKeep(key, q);
    if (sent?.txHash) note({ deposit_tx: sent.txHash });
    return (await this.settle(id, plan, t.id, this.depositWaitMs)) ?? { status: "sending" };
  }

  /** Where a payout stands. Undefined: its cNGN never had a transaction, so it can't have left. */
  async settle(id: string, plan: NairaPayoutPlan, textileId: string | null, waitMs = 0): Promise<NairaPayoutProgress | undefined> {
    const key = `${id}-deposit`;
    if (!this.evm.has(key)) return undefined;
    const s = await this.evm.settled(key, waitMs, this.pollMs);
    const tx = s.txHash ? { deposit_tx: s.txHash } : {};
    const fee = s.feePaid ? { fee_paid: s.feePaid.toString() } : {};
    if (s.status === "failed" && !s.nonceTaken) return { status: "failed", ...tx, ...fee, error: "The cNGN transfer didn't go through, so your cNGN didn't move." };
    if (s.status === "pending" && !s.nonceTaken) return { status: "sending", ...tx };

    const t = textileId ? await this.latest(textileId).catch(() => undefined) : undefined;
    if (s.nonceTaken) {
      // No receipt either way: only Busha having the money settles it.
      const arrived = t && !["AWAITING_FUNDS", "EXPIRED"].includes(t.status);
      if (!arrived) {
        return s.status === "failed"
          ? { status: "failed", ...tx, error: "Bitdrum can't confirm this cNGN transfer: another transaction took its place. Check your cNGN balance before sending again." }
          : { status: "sending", ...tx };
      }
    }
    if (!t) return { status: "processing", ...tx, ...fee };
    const short = t.status === "COMPLETED" && t.targetKobo < plan.minKobo ? "Busha paid less than the minimum you approved, because the cNGN arrived after its price window." : undefined;
    const message = short ?? STATUS_NOTE[t.status];
    return { status: LOCAL_STATUS[t.status], ...tx, ...fee, target_kobo: t.targetKobo.toString(), ...(message ? { error: message } : {}) };
  }

  /**
   * Sends Bitdrum's fee for a payout the bank has received. The human approved
   * it with the payout. The address is this server's setting and the amount
   * can't pass its rate, so an edited record can't redirect or raise it.
   */
  /** The most Bitdrum's fee can be, in cNGN base units: its ceiling in kobo, at 10,000 units a kobo. */
  feeCeilingUnits(): bigint {
    return this.bitdrumFee ? BigInt(this.bitdrumFee.maxKobo) * 10_000n : 0n;
  }

  async collectFee(id: string, plan: NairaPayoutPlan): Promise<NairaPayoutProgress> {
    const key = `${id}-fee`;
    let units: bigint | undefined;
    if (!this.evm.has(key) || this.evm.notSent(key)) {
      if (!this.bitdrumFee) return { bitdrum_fee_status: "unpaid" };
      const allowed = feeInCngn(this.bitdrumFee, plan.sendUnits);
      units = plan.feeUnits < allowed ? plan.feeUnits : allowed;
      if (units <= 0n) return { bitdrum_fee_status: "unpaid" };
      const { chain, cngn } = this.place();
      const q = await this.evm.quoteCall(chain.id, cngn.address, ERC20.encodeFunctionData("transfer", [this.bitdrumFee.address, units]), "native", plan.maxFee);
      await this.evm.sendOrKeep(key, q);
    }
    const s = await this.evm.settled(key, Math.min(this.depositWaitMs, FEE_WAIT_MS), this.pollMs);
    const noted = { ...(units === undefined ? {} : { bitdrum_fee: units.toString() }), ...(s.txHash ? { bitdrum_fee_tx: s.txHash } : {}) };
    if (s.status === "pending") return { bitdrum_fee_status: "sending", ...noted };
    if (s.status === "failed") return { bitdrum_fee_status: "unpaid", ...noted };
    const deposit = await this.evm.settled(`${id}-deposit`, 0, this.pollMs);
    return { bitdrum_fee_status: "paid", ...noted, fee_paid: ((deposit.feePaid ?? 0n) + (s.feePaid ?? 0n)).toString() };
  }

  /** The newest state of a transfer, following Textile's retry when a payout stalled. */
  private async latest(textileId: string) {
    const chainId = EVM_CHAINS.bsc!.chainId;
    const me = this.evm.address;
    const proof = await this.evm.takerControlProof(chainId);
    const { transfer, retryIds } = await this.ramp.read(textileId, me, chainId, proof);
    if (transfer.status !== "SENDING" || retryIds.length === 0) return transfer;
    const retry = await this.ramp.read(retryIds[retryIds.length - 1]!, me, chainId, proof).catch(() => undefined);
    return retry?.transfer ?? transfer;
  }
}
