import crypto from "node:crypto";
import { UserError } from "../errors.js";
import { cappedJson } from "./market.js";

/**
 * Bills through FalconPay's bill-payment API: airtime, data bundles, TV
 * subscriptions and electricity.
 *
 * FalconPay pays them from Cracked Studios' own FalconPay wallet, which the
 * company funds in Naira. A user never deals with FalconPay: they pay Cracked
 * Studios in USDT first, and only then does Bitdrum pay the bill here
 * (src/bills.ts). FalconPay's own wording never reaches the agent.
 *
 * From FalconPay's docs and its live API on 2026-12-01. Where they differ,
 * this follows what the API did:
 * - A customer check that fails answers 200 with `WrongBillersCode` (docs: 404).
 * - A reference FalconPay has never seen reads `status: "not_found"` (docs: 404).
 * - A quote needs an amount even for a fixed-price plan, and doesn't check it
 *   against the plan's price, so the price comes from the plan list.
 * A 202 or a pending status settles by itself and must never be retried under
 * a new reference, a 422 is a decline (FalconPay refunds its wallet in full),
 * and a 503 means nothing was debited.
 */

const LIVE = "https://payment.falconpay.ng/v1";
const SANDBOX = "https://sandbox.falconpay.ng/v1";
/** Live answers took 2 to 6 seconds on 2026-12-01. */
const TIMEOUT_MS = 30_000;
const MAX_BODY = 512 * 1024;
const CATALOG_TTL_MS = 15 * 60_000;
/** A webhook signed further from now than this is refused. Events only prompt a status check, so this needn't be tight. */
const MAX_SIGNATURE_AGE_MS = 7 * 86_400_000;

export const BILL_PRODUCTS = ["airtime", "data", "tv", "electricity"] as const;
export type BillProduct = (typeof BILL_PRODUCTS)[number];

/** What a product's account number is. */
export const ACCOUNT_KIND: Readonly<Record<BillProduct, string>> = { airtime: "phone number", data: "phone number", tv: "smartcard number", electricity: "meter number" };

/** Bitdrum's names for providers it knows, by FalconPay's id. Others show FalconPay's own name, if it reads as one. */
const NAMES: Readonly<Record<string, string>> = {
  mtn: "MTN", airtel: "Airtel", glo: "Glo", etisalat: "9mobile",
  "mtn-data": "MTN", "airtel-data": "Airtel", "glo-data": "Glo", "etisalat-data": "9mobile",
  dstv: "DStv", gotv: "GOtv", startimes: "StarTimes",
};

/** Names a human might use for a provider, against FalconPay's ids. */
const ALIASES: Readonly<Record<BillProduct, Readonly<Record<string, string>>>> = {
  airtime: { "9mobile": "etisalat", t2: "etisalat" },
  data: { mtn: "mtn-data", airtel: "airtel-data", glo: "glo-data", "9mobile": "etisalat-data", etisalat: "etisalat-data", t2: "etisalat-data" },
  tv: {},
  electricity: {
    kaduna: "kaduna-electric", kaedco: "kaduna-electric", ikeja: "ikeja-electric", ikedc: "ikeja-electric", eko: "eko-electric", ekedc: "eko-electric",
    abuja: "abuja-electric", aedc: "abuja-electric", kano: "kano-electric", kedco: "kano-electric", "port harcourt": "portharcourt-electric", phed: "portharcourt-electric",
    jos: "jos-electric", jed: "jos-electric", enugu: "enugu-electric", eedc: "enugu-electric", ibadan: "ibadan-electric", ibedc: "ibadan-electric",
    benin: "benin-electric", bedc: "benin-electric", aba: "aba-electric", aple: "aba-electric", yola: "yola-electric", yedc: "yola-electric",
  },
};

/** The mobile network a phone product's provider is for. */
export const mobileNetwork = (serviceId: string): string | undefined => {
  const id = serviceId.replace(/-data$/, "");
  return ["mtn", "airtel", "glo", "etisalat"].includes(id) ? id : undefined;
};

/** The prefixes each network was first given. Numbers can move between networks, so a mismatch only ever prompts a check. */
const PREFIXES: Readonly<Record<string, readonly string[]>> = {
  mtn: ["0703", "0706", "0803", "0806", "0810", "0813", "0814", "0816", "0903", "0906", "0913", "0916"],
  airtel: ["0701", "0708", "0802", "0808", "0812", "0901", "0902", "0904", "0907", "0912"],
  glo: ["0705", "0805", "0807", "0811", "0815", "0905", "0915"],
  etisalat: ["0809", "0817", "0818", "0908", "0909"],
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

/** The network a number's prefix was first given to (FalconPay's airtime id), if Bitdrum knows it. */
export function usualNetwork(phone: string): string | undefined {
  const prefix = phone.slice(0, 4);
  return Object.keys(PREFIXES).find((n) => PREFIXES[n]!.includes(prefix));
}

/** A product's account number, checked and written the one way FalconPay takes it. */
export function billAccount(product: BillProduct, input: string): string {
  if (product === "airtime" || product === "data") return nigerianMobile(input);
  const text = input.replace(/[\s.]/g, "");
  if (product === "tv") {
    if (!/^\d{10,12}$/.test(text)) throw new UserError("A smartcard or IUC number is 10 to 12 digits.");
    return text;
  }
  // Prepaid meters are 11 to 13 digits; some postpaid account numbers carry dashes or slashes.
  if (!/^\d[\d/-]{5,24}$/.test(text) || text.replace(/\D/g, "").length < 6) throw new UserError("A meter or account number is at least 6 digits.");
  return text;
}

/** Its last four characters: all Bitdrum shows of a number once its order has gone to FalconPay. */
export const accountEnding = (account: string) => account.replace(/\D/g, "").slice(-4);

/** Text from FalconPay shown to the human or the agent: it must look like a name or a plan, nothing more. */
const SAFE_TEXT = /^[\p{L}\p{N} .,+()/&:%'₦-]{1,100}$/u;
const safeText = (v: unknown): string | undefined => {
  if (typeof v !== "string") return undefined;
  const t = v.normalize("NFKC").trim().replace(/\s+/g, " ");
  return SAFE_TEXT.test(t) ? t : undefined;
};
/** A person or business named by a provider's customer check. */
const PERSON = /^[\p{L}\p{M}0-9 .,'&()/-]{2,100}$/u;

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
  if (status === 401 || status === 403) return new FalconPayError("FalconPay refused Bitdrum's access, so bills can't be paid right now.", status);
  if (status === 502 || status === 503) return new FalconPayError("This provider's service is down right now. Try again later.", status);
  if (status >= 500) return new FalconPayError("FalconPay couldn't answer right now. Try again in a few minutes.", status);
  if (what === "quote" && (status === 400 || status === 422)) return new FalconPayError("FalconPay won't sell that amount from that provider.", status);
  return new FalconPayError("FalconPay refused this request.", status);
}

/** Naira as FalconPay writes it (a number or a decimal string), in kobo. */
export function koboOf(v: unknown): bigint {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\s*\d{1,12}(\.\d{1,6})?\s*$/.test(v) ? Number(v) : Number.NaN;
  if (!Number.isFinite(n) || n < 0 || n > 1e12) throw malformed();
  return BigInt(Math.round(n * 100));
}

/** Kobo as the Naira amount FalconPay takes. */
export const nairaOf = (kobo: bigint): number => Number(kobo) / 100;

/** An electricity token, as a provider gives it: digits, perhaps in groups. */
function tokenOf(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.replace(/^\s*(token|code)\s*:?\s*/i, "").trim();
  return /^\d[\d -]{8,58}\d$/.test(t) ? t : undefined;
}

/** Electricity units (kWh), as a provider gives them. */
function energyOf(v: unknown): string | undefined {
  const t = typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "string" ? v.trim() : "";
  const m = /^(\d{1,7}(\.\d{1,4})?)(\s*kwh)?$/i.exec(t);
  return m ? m[1] : undefined;
}

export interface BillService {
  product: BillProduct;
  serviceId: string;
  name: string;
  minKobo: bigint;
  maxKobo: bigint;
}

/** A fixed-price data bundle or TV package. */
export interface BillPlan {
  code: string;
  name: string;
  priceKobo: bigint;
}

/** Who a provider says an account belongs to. */
export interface BillCustomer {
  name?: string;
  /** What the provider says the meter owes, which it may take from a payment. */
  arrearsKobo?: bigint;
}

/** A priced purchase. `face`, `net`, `exp` and `token` go back to FalconPay exactly as it gave them. */
export interface BillQuote {
  serviceId: string;
  faceKobo: bigint;
  discountKobo: bigint;
  debitKobo: bigint;
  face: number;
  net: number;
  exp: number;
  token: string;
}

/** What a delivered purchase came with. */
export interface BillDetails {
  reference?: string;
  debitKobo?: bigint;
  discountKobo?: bigint;
  /** Prepaid electricity: the token to enter on the meter, and its units. */
  token?: string;
  energy?: string;
}

/**
 * What a purchase request came to. `declined`: FalconPay refused it and
 * debited nothing. `retry`: nothing was debited, but it may work later.
 * `duplicate`: this reference was placed before. `unknown`: the answer was
 * lost, so only reading the reference's status can tell.
 */
export type PayOutcome =
  | ({ kind: "completed" } & BillDetails)
  | { kind: "pending"; reference?: string }
  | { kind: "declined"; status: number }
  | { kind: "retry"; status: number }
  | { kind: "duplicate" }
  | { kind: "unknown" };

/** A purchase as FalconPay last reported it. */
export interface BillStatus extends BillDetails {
  state: "completed" | "pending" | "failed";
}

export interface PayRequest {
  reference: string;
  product: BillProduct;
  serviceId: string;
  /** The face value, in kobo: what the quote and, for a plan, its price say. */
  faceKobo: bigint;
  /** The phone, smartcard or meter number. */
  account: string;
  variation?: string;
  /** TV and electricity: the customer's mobile number, which FalconPay requires. */
  phone?: string;
  quote: BillQuote;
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

/** FalconPay's id for a purchase, what it took, and any token, from a status or purchase answer. */
function details(d: Record<string, unknown>): BillDetails {
  const out: BillDetails = {};
  if (typeof d.transaction_reference === "string" && REFERENCE_TEXT.test(d.transaction_reference)) out.reference = d.transaction_reference;
  try {
    if (d.amount_debited !== undefined && d.amount_debited !== null) out.debitKobo = koboOf(d.amount_debited);
    if (d.discount !== undefined && d.discount !== null) out.discountKobo = koboOf(d.discount);
  } catch {
    // Amounts are for the record only: an odd one is left off rather than failing the purchase.
  }
  const token = tokenOf(d.token);
  if (token) out.token = token;
  const energy = energyOf(d.units);
  if (energy) out.energy = energy;
  return out;
}

export interface FalconPayApi {
  /** Naira the company's FalconPay wallet can spend now, in kobo. */
  spendable(): Promise<bigint>;
  services(product: BillProduct): Promise<BillService[]>;
  /** A data provider's bundles or a TV provider's packages. */
  plans(product: "data" | "tv", serviceId: string): Promise<BillPlan[]>;
  /** Who the provider says the account belongs to. Undefined: it doesn't recognise the number. */
  verify(product: "tv" | "electricity", serviceId: string, account: string, variation?: string): Promise<BillCustomer | undefined>;
  quote(product: BillProduct, serviceId: string, faceKobo: bigint, variation?: string): Promise<BillQuote>;
  pay(p: PayRequest): Promise<PayOutcome>;
  /** Undefined: FalconPay has no purchase under this reference. */
  status(reference: string): Promise<BillStatus | undefined>;
}

export class FalconPayClient implements FalconPayApi {
  readonly base: string;
  private readonly servicesCache = new Map<BillProduct, { at: number; list: BillService[] }>();
  private readonly plansCache = new Map<string, { at: number; list: BillPlan[] }>();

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

  async services(product: BillProduct): Promise<BillService[]> {
    const hit = this.servicesCache.get(product);
    if (hit && Date.now() - hit.at < CATALOG_TTL_MS) return hit.list;
    const d = await this.read(`/api/bills/services?product=${product}`);
    if (!Array.isArray(d)) throw malformed();
    const list: BillService[] = [];
    for (const s of d as Array<Record<string, unknown>>) {
      const id = typeof s?.service_id === "string" && /^[a-z0-9-]{2,40}$/.test(s.service_id) ? s.service_id : undefined;
      if (!id) continue;
      try {
        list.push({ product, serviceId: id, name: NAMES[id] ?? safeText(s.name) ?? id, minKobo: koboOf(s.min), maxKobo: koboOf(s.max) });
      } catch {
        // A provider FalconPay describes oddly is left out, not guessed at.
      }
    }
    this.servicesCache.set(product, { at: Date.now(), list });
    return list;
  }

  async plans(product: "data" | "tv", serviceId: string): Promise<BillPlan[]> {
    const key = `${product}/${serviceId}`;
    const hit = this.plansCache.get(key);
    if (hit && Date.now() - hit.at < CATALOG_TTL_MS) return hit.list;
    const d = (await this.read(`/api/bills/variations?product=${product}&service_id=${encodeURIComponent(serviceId)}`)) as { service_id?: unknown; variations?: unknown } | null;
    if (!d || typeof d !== "object" || !Array.isArray(d.variations) || (d.service_id !== undefined && d.service_id !== serviceId)) throw malformed();
    const list: BillPlan[] = [];
    for (const v of d.variations as Array<Record<string, unknown>>) {
      const code = typeof v?.variation_code === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(v.variation_code) ? v.variation_code : undefined;
      if (!code) continue;
      try {
        const priceKobo = koboOf(v.amount);
        if (priceKobo > 0n) list.push({ code, name: safeText(v.name) ?? code, priceKobo });
      } catch {
        // Left out, as above.
      }
    }
    this.plansCache.set(key, { at: Date.now(), list });
    return list;
  }

  async verify(product: "tv" | "electricity", serviceId: string, account: string, variation?: string): Promise<BillCustomer | undefined> {
    const r = await this.call("POST", "/api/bills/verify", { product, service_id: serviceId, customer_id: account, ...(variation ? { variation_code: variation } : {}) });
    if (r.status === 400 || r.status === 404 || r.status === 422) return undefined;
    if (r.status < 200 || r.status >= 300) throw refusal(r.status, "read");
    const d = r.json?.data as Record<string, unknown> | null | undefined;
    // Live, a number the provider doesn't know answers 200 with its own error and WrongBillersCode.
    if (!d || typeof d !== "object" || d.WrongBillersCode === true || d.error !== undefined) return undefined;
    const raw = d.Customer_Name ?? d.customer_name ?? d.CustomerName ?? d.name;
    const name = typeof raw === "string" ? raw.normalize("NFKC").trim().replace(/\s+/g, " ") : "";
    const out: BillCustomer = {};
    if (PERSON.test(name)) out.name = name;
    try {
      if (d.Customer_Arrears !== undefined && d.Customer_Arrears !== null && d.Customer_Arrears !== "") {
        const arrears = koboOf(d.Customer_Arrears);
        if (arrears > 0n) out.arrearsKobo = arrears;
      }
    } catch {
      // Shown only as a warning: an odd value is left off.
    }
    return out;
  }

  async quote(product: BillProduct, serviceId: string, faceKobo: bigint, variation?: string): Promise<BillQuote> {
    const query = new URLSearchParams({ product, service_id: serviceId, amount: String(nairaOf(faceKobo)), ...(variation ? { variation_code: variation } : {}) });
    const d = (await this.read(`/api/bills/quote?${query}`, "quote")) as Record<string, unknown> | null;
    if (!d || typeof d !== "object" || d.service_id !== serviceId) throw malformed();
    const { face_amount: face, amount_to_be_debited: net, your_discount: discount, quote_exp: exp, quote_token: token } = d;
    if (typeof face !== "number" || typeof net !== "number" || typeof exp !== "number" || !Number.isSafeInteger(exp)) throw malformed();
    if (typeof token !== "string" || !/^[A-Za-z0-9._~+/=-]{16,512}$/.test(token)) throw malformed();
    const quotedKobo = koboOf(face);
    const debitKobo = koboOf(net);
    const discountKobo = koboOf(discount ?? 0);
    // A quote for another amount, or one that charges more than the bill is worth, isn't this purchase.
    if (quotedKobo !== faceKobo || debitKobo > quotedKobo) throw malformed();
    return { serviceId, faceKobo, discountKobo, debitKobo, face, net, exp, token };
  }

  async pay(p: PayRequest): Promise<PayOutcome> {
    let r: { status: number; json: Record<string, unknown> | undefined };
    try {
      r = await this.call("POST", "/api/bills/pay", {
        reference: p.reference,
        product: p.product,
        service_id: p.serviceId,
        amount: nairaOf(p.faceKobo),
        customer_id: p.account,
        ...(p.variation ? { variation_code: p.variation } : {}),
        ...(p.phone ? { phone: p.phone } : {}),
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
    // Live, a reference FalconPay has never seen answers 200 with status "not_found".
    if (typeof d.status === "string" && d.status.trim().toLowerCase() === "not_found") return undefined;
    return { state: stateOf(d.status, d.settled), ...details(d) };
  }
}

let shared: { key: string; client: FalconPayClient } | undefined;

/** One per process. */
export function sharedFalconPay(apiKey: string): FalconPayClient {
  if (shared?.key !== apiKey) shared = { key: apiKey, client: new FalconPayClient(apiKey) };
  return shared.client;
}

/** A provider by FalconPay's id, a name a human uses for it, or the one whose name contains the words given. */
export function findService(list: readonly BillService[], product: BillProduct, query: string): BillService {
  const q = query.trim().toLowerCase();
  const id = ALIASES[product][q] ?? q;
  const exact = list.find((s) => s.serviceId === id);
  if (exact) return exact;
  const named = list.filter((s) => s.name.toLowerCase().includes(q) || s.serviceId.includes(q.replace(/\s+/g, "")));
  if (q.length >= 3 && named.length === 1) return named[0]!;
  throw new UserError(`No single ${product} provider matches "${query.slice(0, 40)}". The providers: ${list.map((s) => s.serviceId).join(", ")}.`);
}

/**
 * Ties a purchase to a hosted user's records, so an event can find them
 * without opening a wallet. The order id has a fixed length at the end, so
 * hyphens inside a user id can't blur where it starts. `at_` ids are from
 * when only airtime was sold.
 */
const REFERENCE = /^bd-(owner|u_[\w-]{6,32})-((?:bl|at)_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export const billReference = (owner: string, orderId: string): string => `bd-${owner}-${orderId}`;

export function parseBillReference(reference: unknown): { userId: string; orderId: string } | undefined {
  if (typeof reference !== "string") return undefined;
  const m = REFERENCE.exec(reference);
  return m ? { userId: m[1]!, orderId: m[2]! } : undefined;
}

/**
 * FalconPay's docs give two ways it signs an event with the webhook secret:
 * `<timestamp>.<raw body>`, the timestamp in its own header (its code sample),
 * and the raw body alone (its formula). Collection events carry both values
 * in one header as `t=…,v1=…`. Either, with the right secret, shows FalconPay
 * sent it, so both are accepted: an event only ever prompts a status check.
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
  if (ts) {
    const atMs = /^\d{9,13}$/.test(ts) ? (ts.length > 11 ? Number(ts) : Number(ts) * 1000) : Date.parse(ts);
    if (Number.isFinite(atMs) && Math.abs(nowMs - atMs) > MAX_SIGNATURE_AGE_MS) return false;
    if (same(Buffer.concat([Buffer.from(`${ts}.`, "utf8"), raw]))) return true;
  }
  return same(raw);
}
