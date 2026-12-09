/**
 * Stellar's public network, through Horizon (accounts, balances, sending and
 * finding transactions) and Soroban RPC (simulating contract calls). Plain
 * HTTPS: no SDK, so nothing here holds a key.
 */
import { Asset, Networks } from "@stellar/stellar-base";
import { cappedJson } from "../wallet/market.js";
import { UserError } from "../errors.js";

export const STELLAR_PASSPHRASE = Networks.PUBLIC;
/** Circle's USDC on Stellar, and its contract (the Stellar Asset Contract) for Soroban calls. */
export const USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
export const USDC = new Asset("USDC", USDC_ISSUER);
export const USDC_CONTRACT = USDC.contractId(STELLAR_PASSPHRASE);
/** Stellar amounts have 7 decimals: USDC and XLM alike. */
export const STELLAR_DECIMALS = 7;

const HORIZON = "https://horizon.stellar.org";
const RPC = "https://mainnet.sorobanrpc.com";
const TIMEOUT_MS = 20_000;
/** Horizon holds a sent transaction until it's in a ledger, or about 30 seconds. */
const SUBMIT_TIMEOUT_MS = 65_000;
const MAX_BODY = 1024 * 1024;
const HASH = /^[0-9a-f]{64}$/;

export interface StellarAccountState {
  sequence: string;
  /** Stroops of XLM. */
  xlm: bigint;
  /** USDC in 7-decimal units. Null: no USDC trustline, so it can't hold USDC yet. */
  usdc: bigint | null;
  /** Who holds the account's own reserve, and its USDC trustline's, when someone sponsors them. */
  accountSponsor?: string;
  usdcSponsor?: string;
}

export type Submitted =
  | { status: "success"; hash: string }
  | { status: "failed"; hash: string; codes: string }
  /** Horizon gave up waiting: the transaction may still land until its time bound. */
  | { status: "pending"; hash: string };

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});

/** "12.3456789" as 7-decimal units. Throws on anything else. */
export function stellarUnits(amount: unknown): bigint {
  if (typeof amount !== "string" || !/^\d{1,12}(\.\d{1,7})?$/.test(amount)) throw new Error("Stellar sent an amount Bitdrum couldn't read.");
  const [whole, frac = ""] = amount.split(".");
  return BigInt(whole!) * 10n ** 7n + BigInt(frac.padEnd(7, "0"));
}

export class StellarNet {
  readonly horizon: string;
  readonly rpcUrl: string;

  constructor(
    opts: { horizon?: string; rpc?: string } = {},
    // Looked up per call, so requests go through the egress guard around the global fetch.
    private readonly doFetch: typeof fetch = (...args) => fetch(...args),
  ) {
    this.horizon = (opts.horizon ?? HORIZON).replace(/\/+$/, "");
    this.rpcUrl = opts.rpc ?? RPC;
  }

  private async get(path: string): Promise<{ status: number; body: Json }> {
    let res: Response;
    try {
      res = await this.doFetch(`${this.horizon}${path}`, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new UserError("Couldn't reach Stellar's network. Nothing was sent. Try again in a minute.");
    }
    const body = obj(await cappedJson(res, MAX_BODY).catch(() => undefined));
    if (!res.ok && res.status !== 404) throw new UserError("Stellar's network didn't answer properly. Nothing was sent. Try again in a minute.");
    return { status: res.status, body };
  }

  /** An account's sequence and balances. Undefined: the account doesn't exist yet. */
  async account(address: string): Promise<StellarAccountState | undefined> {
    const { status, body } = await this.get(`/accounts/${encodeURIComponent(address)}`);
    if (status === 404) return undefined;
    if (body.account_id !== address || typeof body.sequence !== "string") throw new UserError("Stellar's network sent an answer Bitdrum couldn't read.");
    let xlm = 0n;
    let usdc: bigint | null = null;
    let usdcSponsor: string | undefined;
    for (const b of Array.isArray(body.balances) ? body.balances : []) {
      const x = obj(b);
      if (x.asset_type === "native") xlm = stellarUnits(x.balance);
      else if (x.asset_code === "USDC" && x.asset_issuer === USDC_ISSUER) {
        usdc = stellarUnits(x.balance);
        if (typeof x.sponsor === "string") usdcSponsor = x.sponsor;
      }
    }
    return { sequence: body.sequence, xlm, usdc, ...(typeof body.sponsor === "string" ? { accountSponsor: body.sponsor } : {}), ...(usdcSponsor ? { usdcSponsor } : {}) };
  }

  /**
   * What one XLM costs in USDC on Stellar's own exchange: its lowest offer
   * to sell XLM, in USDC's 7-decimal units. Refuses a price outside 0.001 to
   * 100 USDC, which would mean the book can't be trusted right now.
   */
  async xlmPrice(): Promise<bigint> {
    const q = new URLSearchParams({ selling_asset_type: "native", buying_asset_type: "credit_alphanum4", buying_asset_code: "USDC", buying_asset_issuer: USDC_ISSUER, limit: "1" });
    const { body } = await this.get(`/order_book?${q}`);
    const ask = obj(Array.isArray(body.asks) ? body.asks[0] : undefined);
    let price: bigint;
    try {
      price = stellarUnits(ask.price);
    } catch {
      throw new UserError("Couldn't read XLM's price on Stellar right now. Nothing was sent. Try again in a minute.");
    }
    if (price < 10_000n || price > 1_000_000_000n) throw new UserError("XLM's price on Stellar looks wrong right now. Nothing was sent. Try again later.");
    return price;
  }

  /** Whether `from` has paid `to` any USDC, among its last 200 payments. */
  async paidUsdc(from: string, to: string): Promise<boolean> {
    const { status, body } = await this.get(`/accounts/${encodeURIComponent(from)}/payments?order=desc&limit=200`);
    if (status === 404) return false;
    const records = obj(body._embedded).records;
    return (Array.isArray(records) ? records : []).some((r) => {
      const x = obj(r);
      return x.type === "payment" && x.from === from && x.to === to && x.asset_code === "USDC" && x.asset_issuer === USDC_ISSUER && x.transaction_successful !== false;
    });
  }

  /** Whether a transaction is in a ledger, and whether it succeeded. Undefined: Horizon has no record of it. */
  async outcome(hash: string): Promise<"success" | "failed" | undefined> {
    if (!HASH.test(hash)) return undefined;
    const { status, body } = await this.get(`/transactions/${hash}`);
    if (status === 404) return undefined;
    return body.successful === true ? "success" : "failed";
  }

  /** USDC a successful transaction paid `address`, in 7-decimal units. Undefined: not in a ledger yet. */
  async usdcPaid(hash: string, address: string): Promise<bigint | undefined> {
    const state = await this.outcome(hash);
    if (state !== "success") return state === "failed" ? 0n : undefined;
    const { body } = await this.get(`/transactions/${hash}/effects?limit=200`);
    let paid = 0n;
    for (const e of Array.isArray(obj(body._embedded).records) ? (obj(body._embedded).records as unknown[]) : []) {
      const x = obj(e);
      if (x.type === "account_credited" && x.account === address && x.asset_code === "USDC" && x.asset_issuer === USDC_ISSUER) paid += stellarUnits(x.amount);
    }
    return paid;
  }

  /** Sends a signed transaction and waits for its ledger. */
  async submit(envelope: string, hash: string): Promise<Submitted> {
    let res: Response;
    try {
      res = await this.doFetch(`${this.horizon}/transactions`, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ tx: envelope }).toString(),
        redirect: "error",
        signal: AbortSignal.timeout(SUBMIT_TIMEOUT_MS),
      });
    } catch {
      return { status: "pending", hash };
    }
    const body = obj(await cappedJson(res, MAX_BODY).catch(() => undefined));
    if (res.ok && body.successful === true) return { status: "success", hash };
    if (res.status === 400) {
      const codes = obj(obj(body.extras).result_codes);
      const ops = Array.isArray(codes.operations) ? codes.operations.filter((c) => typeof c === "string") : [];
      return { status: "failed", hash, codes: [codes.transaction, ...ops].filter(Boolean).join(", ") || "rejected" };
    }
    return { status: "pending", hash };
  }

  /** Soroban RPC's simulation of a contract call: what it needs to run, and what it authorizes. */
  async simulate(envelope: string): Promise<{ transactionData: string; minResourceFee: bigint; auth: string[] }> {
    let res: Response;
    try {
      res = await this.doFetch(this.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "simulateTransaction", params: { transaction: envelope } }),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new UserError("Couldn't reach Stellar's network. Nothing was sent. Try again in a minute.");
    }
    const r = obj(obj(await cappedJson(res, MAX_BODY).catch(() => undefined)).result);
    if (typeof r.error === "string") throw new UserError("Stellar's network says this deposit would fail, so it wasn't sent. Check the USDC balance and quote again.");
    const first = obj(Array.isArray(r.results) ? r.results[0] : undefined);
    const auth = Array.isArray(first.auth) ? first.auth.filter((a): a is string => typeof a === "string") : null;
    if (typeof r.transactionData !== "string" || typeof r.minResourceFee !== "string" || !/^\d+$/.test(r.minResourceFee) || !auth) {
      throw new UserError("Stellar's network sent an answer Bitdrum couldn't read. Nothing was sent.");
    }
    return { transactionData: r.transactionData, minResourceFee: BigInt(r.minResourceFee), auth };
  }
}
