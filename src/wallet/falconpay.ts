import crypto from "node:crypto";
import { UserError } from "../errors.js";
import { cappedJson } from "./market.js";

/**
 * Airtime through FalconPay's bill-payment API.
 *
 * FalconPay sells airtime from Cracked Studios' own FalconPay wallet, which the
 * company funds in Naira. A user never deals with FalconPay: they pay Cracked
 * Studios in USDT first, and only then does Bitdrum buy the airtime here
 * (src/airtime.ts). FalconPay's own wording never reaches the agent.
 *
 * From FalconPay's docs and its live API on 2026-12-01: airtime needs no
 * customer check, a quote's token is signed and short-lived, a 202 or a
 * pending status settles by itself and must never be retried under a new
 * reference, a 422 is a decline (FalconPay refunds its wallet in full), and a
 * 503 means nothing was debited.
 */

const LIVE = "https://payment.falconpay.ng/v1";
const SANDBOX = "https://sandbox.falconpay.ng/v1";
/** Live answers took 2 to 6 seconds on 2026-12-01. */
const TIMEOUT_MS = 30_000;
const MAX_BODY = 256 * 1024;
const NETWORKS_TTL_MS = 15 * 60_000;
/** A webhook signed further from now than this is refused. Events only prompt a status check, so this needn't be tight. */
const MAX_SIGNATURE_AGE_MS = 7 * 86_400_000;

/** Bitdrum's names for the networks, against FalconPay's service ids (read live on 2026-12-01). */
export const AIRTIME_NETWORKS = {
  mtn: { serviceId: "mtn", name: "MTN" },
  airtel: { serviceId: "airtel", name: "Airtel" },
  glo: { serviceId: "glo", name: "Glo" },
  "9mobile": { serviceId: "etisalat", name: "9mobile" },
} as const;
export type AirtimeNetworkId = keyof typeof AIRTIME_NETWORKS;
export const AIRTIME_NETWORK_IDS = Object.keys(AIRTIME_NETWORKS) as [AirtimeNetworkId, ...AirtimeNetworkId[]];

/**
 * The prefixes each network was first given. Numbers can move between
 * networks, so a mismatch only ever prompts the human to check.
 */
const PREFIXES: Readonly<Record<AirtimeNetworkId, readonly string[]>> = {
  mtn: ["0703", "0706", "0803", "0806", "0810", "0813", "0814", "0816", "0903", "0906", "0913", "0916"],
  airtel: ["0701", "0708", "0802", "0808", "0812", "0901", "0902", "0904", "0907", "0912"],
  glo: ["0705", "0805", "0807", "0811", "0815", "0905", "0915"],
  "9mobile": ["0809", "0817", "0818", "0908", "0909"],
};

/** A Nigerian mobile number as 11 digits from 0…, 234… or +234…, with or without spaces and dashes. */
export function nigerianMobile(input: string): string {
  const digits = input.replace(/[\s().-]/g, "");
  let local: string | undefined;
  if (/^\+?234\d{10}$/.test(digits)) local = `0${digits.replace(/^\+?234/, "")}`;
  else if (/^0\d{10}$/.test(digits)) local = digits;
  else if (/^[789]\d{9}$/.test(digits)) local = `0${digits}`;
  if (!local || !/^0(70|80|81|90|91)\d{8}$/.test(local)) {
    throw new UserError("That isn't a Nigerian mobile number. Give 11 digits starting with 070, 080, 081, 090 or 091, or +234 and 10 digits.");
  }
  return local;
}

/** The network a number's prefix was first given to, if Bitdrum knows it. */
export function usualNetwork(phone: string): AirtimeNetworkId | undefined {
  const prefix = phone.slice(0, 4);
  return AIRTIME_NETWORK_IDS.find((n) => PREFIXES[n].includes(prefix));
}

/** Its last four digits: all Bitdrum shows of a number once its order has ended. */
export const phoneEnding = (phone: string) => phone.slice(-4);

/** Refusals in Bitdrum's words, so none of FalconPay's text reaches the agent. */
export class FalconPayError extends UserError {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

const malformed = () => new FalconPayError("FalconPay sent an answer Bitdrum couldn't read.");

function refusal(status: number, what: "quote" | "read"): FalconPayError {
  if (status === 429) return new FalconPayError("FalconPay is busy right now. Try again in a minute.", status);
  if (status === 401 || status === 403) return new FalconPayError("FalconPay refused Bitdrum's access, so airtime can't be bought right now.", status);
  if (status === 503) return new FalconPayError("This network's airtime service is down right now. Try again later.", status);
  if (status >= 500) return new FalconPayError("FalconPay couldn't answer right now. Try again in a few minutes.", status);
  if (what === "quote" && (status === 400 || status === 422)) return new FalconPayError("FalconPay won't sell that amount of airtime on that network.", status);
  return new FalconPayError("FalconPay refused this request.", status);
}

/** Naira as FalconPay writes it (a number or a decimal string), in kobo. */
export function koboOf(v: unknown): bigint {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\s*\d{1,12}(\.\d{1,6})?\s*$/.test(v) ? Number(v) : Number.NaN;
  if (!Number.isFinite(n) || n < 0 || n > 1e12) throw malformed();
  return BigInt(Math.round(n * 100));
}

export interface AirtimeNetwork {
  network: AirtimeNetworkId;
  serviceId: string;
  minKobo: bigint;
  maxKobo: bigint;
}

/** A priced purchase. `face`, `net`, `exp` and `token` go back to FalconPay exactly as it gave them. */
export interface AirtimeQuote {
  serviceId: string;
  faceKobo: bigint;
  discountKobo: bigint;
  debitKobo: bigint;
  face: number;
  net: number;
  exp: number;
  token: string;
}

/**
 * What a purchase request came to. `declined`: FalconPay refused it and debited
 * nothing. `retry`: nothing was debited, but it may work later. `duplicate`:
 * this reference was placed before. `unknown`: the answer was lost, so only
 * reading the reference's status can tell.
 */
export type PayOutcome =
  | { kind: "completed"; reference?: string; debitKobo?: bigint; discountKobo?: bigint }
  | { kind: "pending"; reference?: string }
  | { kind: "declined"; status: number }
  | { kind: "retry"; status: number }
  | { kind: "duplicate" }
  | { kind: "unknown" };

/** A purchase as FalconPay last reported it. */
export interface BillStatus {
  state: "completed" | "pending" | "failed";
  reference?: string;
  debitKobo?: bigint;
  discountKobo?: bigint;
}

const DONE = new Set(["completed", "successful", "success", "delivered"]);
const FAILED = new Set(["failed", "declined", "reversed", "refunded", "cancelled", "canceled"]);

/** `settled: false` means FalconPay doesn't know yet, which is never a failure. */
function stateOf(status: unknown, settled: unknown): BillStatus["state"] {
  const s = typeof status === "string" ? status.trim().toLowerCase() : "";
  if (DONE.has(s)) return "completed";
  if (FAILED.has(s) && settled !== false) return "failed";
  return "pending";
}

const REFERENCE_TEXT = /^FalconPay-[A-Za-z0-9]{6,40}$/;

/** FalconPay's own id for a purchase and what it took from the wallet, from a status or purchase answer. */
function details(d: Record<string, unknown>): Omit<BillStatus, "state"> {
  const out: Omit<BillStatus, "state"> = {};
  if (typeof d.transaction_reference === "string" && REFERENCE_TEXT.test(d.transaction_reference)) out.reference = d.transaction_reference;
  try {
    if (d.amount_debited !== undefined && d.amount_debited !== null) out.debitKobo = koboOf(d.amount_debited);
    if (d.discount !== undefined && d.discount !== null) out.discountKobo = koboOf(d.discount);
  } catch {
    // Amounts are for the receipt only: an odd one is left off rather than failing the purchase.
  }
  return out;
}

export interface FalconPayApi {
  /** Naira the company's FalconPay wallet can spend now, in kobo. */
  spendable(): Promise<bigint>;
  networks(): Promise<AirtimeNetwork[]>;
  quote(serviceId: string, naira: number): Promise<AirtimeQuote>;
  pay(p: { reference: string; serviceId: string; naira: number; phone: string; quote: AirtimeQuote }): Promise<PayOutcome>;
  /** Undefined: FalconPay has no purchase under this reference. */
  status(reference: string): Promise<BillStatus | undefined>;
}

export class FalconPayClient implements FalconPayApi {
  readonly base: string;
  private networksCache?: { at: number; list: AirtimeNetwork[] };

  constructor(
    private readonly apiKey: string,
    // Looked up per call, so requests go through the egress guard around the global fetch.
    private readonly doFetch: typeof fetch = (...args) => fetch(...args),
  ) {
    this.base = apiKey.startsWith("sk_test_") ? SANDBOX : LIVE;
  }

  /** Throws only when FalconPay couldn't be reached. Every answer comes back, whatever its status. */
  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> | undefined }> {
    let res: Response;
    try {
      res = await this.doFetch(`${this.base}${path}`, {
        method,
        headers: { "x-api-key": this.apiKey, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // The key goes to this one host and is never carried across a redirect.
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new FalconPayError("Couldn't reach FalconPay. Try again in a minute.");
    }
    const json = await cappedJson(res, MAX_BODY).catch(() => undefined);
    return { status: res.status, json: json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : undefined };
  }

  private async read(path: string, what: "quote" | "read" = "read"): Promise<unknown> {
    const r = await this.call("GET", path);
    if (r.status < 200 || r.status >= 300) throw refusal(r.status, what);
    if (!r.json || !("data" in r.json)) throw malformed();
    return r.json.data;
  }

  async spendable(): Promise<bigint> {
    const d = (await this.read("/api/wallet/balance")) as Record<string, unknown> | null;
    if (!d || typeof d !== "object") throw malformed();
    return koboOf(d.spendable_balance ?? d.balance);
  }

  async networks(): Promise<AirtimeNetwork[]> {
    if (this.networksCache && Date.now() - this.networksCache.at < NETWORKS_TTL_MS) return this.networksCache.list;
    const d = await this.read("/api/bills/services?product=airtime");
    if (!Array.isArray(d)) throw malformed();
    const list: AirtimeNetwork[] = [];
    for (const network of AIRTIME_NETWORK_IDS) {
      const s = (d as Array<Record<string, unknown>>).find((x) => x?.service_id === AIRTIME_NETWORKS[network].serviceId);
      if (!s) continue;
      try {
        list.push({ network, serviceId: AIRTIME_NETWORKS[network].serviceId, minKobo: koboOf(s.min), maxKobo: koboOf(s.max) });
      } catch {
        // A network FalconPay describes oddly is left out, not guessed at.
      }
    }
    this.networksCache = { at: Date.now(), list };
    return list;
  }

  async quote(serviceId: string, naira: number): Promise<AirtimeQuote> {
    const d = (await this.read(`/api/bills/quote?product=airtime&service_id=${encodeURIComponent(serviceId)}&amount=${naira}`, "quote")) as Record<string, unknown> | null;
    if (!d || typeof d !== "object" || d.service_id !== serviceId) throw malformed();
    const { face_amount: face, amount_to_be_debited: net, your_discount: discount, quote_exp: exp, quote_token: token } = d;
    if (typeof face !== "number" || typeof net !== "number" || typeof exp !== "number" || !Number.isSafeInteger(exp)) throw malformed();
    if (typeof token !== "string" || !/^[A-Za-z0-9._~+/=-]{16,512}$/.test(token)) throw malformed();
    const faceKobo = koboOf(face);
    const debitKobo = koboOf(net);
    const discountKobo = koboOf(discount ?? 0);
    // A quote for another amount, or one that charges more than the airtime is worth, isn't this purchase.
    if (faceKobo !== BigInt(naira) * 100n || debitKobo > faceKobo) throw malformed();
    return { serviceId, faceKobo, discountKobo, debitKobo, face, net, exp, token };
  }

  async pay(p: { reference: string; serviceId: string; naira: number; phone: string; quote: AirtimeQuote }): Promise<PayOutcome> {
    let r: { status: number; json: Record<string, unknown> | undefined };
    try {
      r = await this.call("POST", "/api/bills/pay", {
        reference: p.reference,
        product: "airtime",
        service_id: p.serviceId,
        amount: p.naira,
        customer_id: p.phone,
        face_amount: p.quote.face,
        net_amount: p.quote.net,
        quote_exp: p.quote.exp,
        quote_token: p.quote.token,
      });
    } catch {
      // It may have arrived: only its status can tell.
      return { kind: "unknown" };
    }
    if (r.status === 409) return { kind: "duplicate" };
    if (r.status === 503 || r.status === 429) return { kind: "retry", status: r.status };
    if (r.status === 400 || r.status === 401 || r.status === 403 || r.status === 422) return { kind: "declined", status: r.status };
    if (r.status === 202) {
      const d = r.json?.data;
      const reference = d && typeof d === "object" ? details(d as Record<string, unknown>).reference : undefined;
      return { kind: "pending", ...(reference ? { reference } : {}) };
    }
    if (r.status === 200 || r.status === 201) {
      const d = r.json?.data as Record<string, unknown> | undefined;
      if (!d || typeof d !== "object") return { kind: "unknown" };
      const more = details(d);
      return stateOf(d.status, true) === "completed" ? { kind: "completed", ...more } : { kind: "pending", ...(more.reference ? { reference: more.reference } : {}) };
    }
    // Anything else (a 5xx, a gateway's page) says nothing about whether it was placed.
    return { kind: "unknown" };
  }

  async status(reference: string): Promise<BillStatus | undefined> {
    const r = await this.call("GET", `/api/bills/status?reference=${encodeURIComponent(reference)}`);
    if (r.status === 404 || r.json?.error === "NOT_FOUND") return undefined;
    if (r.status < 200 || r.status >= 300) throw refusal(r.status, "read");
    const d = r.json?.data as Record<string, unknown> | null | undefined;
    if (!d || typeof d !== "object") throw malformed();
    if (d.reference !== undefined && d.reference !== reference) throw malformed();
    return { state: stateOf(d.status, d.settled), ...details(d) };
  }
}

let shared: { key: string; client: FalconPayClient } | undefined;

/** One per process. */
export function sharedFalconPay(apiKey: string): FalconPayClient {
  if (shared?.key !== apiKey) shared = { key: apiKey, client: new FalconPayClient(apiKey) };
  return shared.client;
}

/**
 * Ties a purchase to a hosted user's records, so an event can find them
 * without opening a wallet. The order id has a fixed length at the end, so
 * hyphens inside a user id can't blur where it starts.
 */
const REFERENCE = /^bd-(owner|u_[\w-]{6,32})-(at_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export const airtimeReference = (owner: string, orderId: string): string => `bd-${owner}-${orderId}`;

export function parseAirtimeReference(reference: unknown): { userId: string; orderId: string } | undefined {
  if (typeof reference !== "string") return undefined;
  const m = REFERENCE.exec(reference);
  return m ? { userId: m[1]!, orderId: m[2]! } : undefined;
}

/**
 * FalconPay signs `<timestamp>.<raw body>` with the webhook secret, the
 * timestamp in its own header. Collection events carry both in one header as
 * `t=…,v1=…`. One part of the docs gives the body alone, so that's accepted
 * when no timestamp came.
 */
export function verifyFalconPaySignature(raw: Buffer, signature: unknown, timestamp: unknown, secret: string, nowMs = Date.now()): boolean {
  if (!secret || typeof signature !== "string") return false;
  let sig = signature.trim();
  let ts = typeof timestamp === "string" ? timestamp.trim() : undefined;
  const parts = Object.fromEntries(sig.split(",").map((p) => p.split("=").map((s) => s.trim())).filter((kv) => kv.length === 2));
  if (parts.v1) {
    sig = parts.v1;
    ts = parts.t ?? ts;
  }
  if (!/^[0-9a-f]{64}$/i.test(sig)) return false;
  const given = Buffer.from(sig.toLowerCase(), "utf8");
  const same = (data: Buffer) => {
    const expected = Buffer.from(crypto.createHmac("sha256", secret).update(data).digest("hex"), "utf8");
    return expected.length === given.length && crypto.timingSafeEqual(expected, given);
  };
  if (ts === undefined || ts === "") return same(raw);
  if (!/^\d{9,13}$/.test(ts)) return false;
  const atMs = ts.length > 11 ? Number(ts) : Number(ts) * 1000;
  if (Math.abs(nowMs - atMs) > MAX_SIGNATURE_AGE_MS) return false;
  return same(Buffer.concat([Buffer.from(`${ts}.`, "utf8"), raw]));
}
