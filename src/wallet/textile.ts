import { UserError } from "../errors.js";
import { cappedJson } from "./market.js";

/**
 * Textile's RFQ API. It quotes and hands back a transaction; it never holds
 * funds or signs. Its answers are untrusted: `checkSwapTx` holds them to what
 * the human approved, and its free-text messages are never passed to the agent.
 */

const API = "https://api.textilecredit.com/v2";
/** A firm quote can hold the connection this long while makers answer (Textile's documented client timeout). */
const FIRM_TIMEOUT_MS = 75_000;
const TIMEOUT_MS = 15_000;
/** Far above any real answer. A reply can't be allowed to fill the server's memory. */
const MAX_BODY = 256 * 1024;

export interface RfqBody {
  chainId: number;
  sellToken: string;
  buyToken: string;
  /** Exact input, in base units: the most that can leave the wallet. */
  sellAmount: string;
}

export interface RfqPreview {
  buyAmount: bigint;
  takerPays: bigint;
  feeAmount: bigint;
}

export interface RfqFirm extends RfqPreview {
  rfqId: string;
  reactor: string;
  /** Unix ms. Past it Textile no longer stands behind this quote. */
  expiresAt: number;
  swap: { to: string; data: string; value: string; chainId: number };
}

const malformed = () => new UserError("Textile sent an answer Bitdrum couldn't read. Nothing was swapped.");

function baseUnits(v: unknown): bigint {
  if (typeof v !== "string" || !/^\d{1,78}$/.test(v)) throw malformed();
  return BigInt(v);
}

/** Fixed wording by error code: Textile's own message text never reaches the agent. */
function refusal(status: number, body: { error?: { code?: unknown; details?: { reason?: unknown } } } | undefined): UserError {
  const code = body?.error?.code;
  const reason = body?.error?.details?.reason;
  if (status === 429 || code === "rate_limited") return new UserError("Textile is busy with other quotes. Nothing was swapped. Try again in a minute.");
  // Textile's docs don't say whose funds: on 31 Dec 2026 it came back for a wallet holding the full amount,
  // when the maker's own price had been wrong, so it isn't blamed on the wallet.
  if (reason === "insufficient_funds") return new UserError("Textile couldn't fill this swap at its price: it reported insufficient funds, usually the market maker's. Nothing was swapped. Quote again.");
  if (reason === "corridor_unavailable") return new NoQuote(false, "Textile isn't offering that pair right now. Nothing was swapped.");
  if (status === 401 || status === 403) return new UserError("Textile refused this server's API key. Nothing was swapped.");
  if (status === 400) return new UserError("Textile refused that amount. The minimum is about $1. Nothing was swapped.");
  return new UserError("Textile is unavailable right now. Nothing was swapped. Try again in a minute.");
}

/**
 * No maker priced the trade. `retryable`: makers were asked and none answered
 * in time (`no_valid_quote`), which Textile's docs say to simply ask again.
 */
export class NoQuote extends UserError {
  constructor(readonly retryable = false, message = "Textile has no price for that size right now. Nothing was swapped. Try again or use a smaller amount.") {
    super(message);
  }
}
const noQuote = (retryable = false) => new NoQuote(retryable);

export class TextileClient {
  constructor(
    private readonly apiKey: string,
    // Looked up per call, so requests go through the egress guard around the global fetch.
    private readonly doFetch: typeof fetch = (...args) => fetch(...args),
  ) {}

  private async post(path: string, body: unknown, timeoutMs: number): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.doFetch(`${API}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        // The key goes to this one host and is never carried across a redirect.
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new UserError("Couldn't reach Textile. Nothing was swapped. Try again in a minute.");
    }
    let parsed: unknown;
    try {
      parsed = await cappedJson(res, MAX_BODY);
    } catch {
      throw malformed();
    }
    const json = parsed as { data?: Record<string, unknown>; error?: { code?: unknown; details?: { reason?: unknown } } } | undefined;
    if (!res.ok) throw refusal(res.status, json);
    if (!json?.data || typeof json.data !== "object") throw malformed();
    return json.data;
  }

  /** An indicative price. Nothing is reserved. */
  async preview(body: RfqBody): Promise<RfqPreview> {
    const d = await this.post("/rfq/preview", body, TIMEOUT_MS);
    if (d.status !== "preview") throw noQuote();
    return { buyAmount: baseUnits(d.buyAmount), takerPays: baseUnits(d.takerPays), feeAmount: baseUnits(d.feeAmount) };
  }

  /** A firm quote bound to `taker`, with the transaction that executes it. */
  async request(body: RfqBody, taker: string): Promise<RfqFirm> {
    const d = await this.post("/rfq/request", { ...body, taker }, FIRM_TIMEOUT_MS);
    if (d.status === "no_quote") throw noQuote(d.reason === "no_valid_quote");
    if (d.status !== "quoted") throw noQuote();
    const q = d.quote as Record<string, unknown> | undefined;
    const swap = (d.transactions as { swap?: Record<string, unknown> } | undefined)?.swap;
    if (!q || !swap || typeof d.rfqId !== "string" || !/^[\w-]{1,100}$/.test(d.rfqId)) throw malformed();
    const expiresAt = Date.parse(String(q.expiresAt));
    if (!Number.isFinite(expiresAt) || typeof q.reactor !== "string" || typeof swap.to !== "string" || typeof swap.data !== "string" || typeof swap.chainId !== "number") throw malformed();
    return {
      rfqId: d.rfqId,
      buyAmount: baseUnits(q.buyAmount),
      takerPays: baseUnits(q.takerPays),
      feeAmount: baseUnits(q.feeAmount),
      reactor: q.reactor,
      expiresAt,
      swap: { to: swap.to, data: swap.data, value: String(swap.value ?? ""), chainId: swap.chainId },
    };
  }

  /** Tells Textile the transaction went out. A courtesy: settlement is read from the chain either way. */
  async submit(rfqId: string, txHash: string): Promise<void> {
    await this.post(`/rfq/${rfqId}/submit`, { txHash }, TIMEOUT_MS);
  }

  /** Releases a firm quote Bitdrum won't use. */
  async cancel(rfqId: string): Promise<void> {
    await this.post(`/rfq/${rfqId}/cancel`, {}, TIMEOUT_MS);
  }
}
